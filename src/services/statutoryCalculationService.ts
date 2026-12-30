import StatutoryRule, { IStatutoryRule, StatutoryRuleType } from '../models/StatutoryRule';
import TaxSlab from '../models/TaxSlab';
import { percentOf } from '../utils/payrollMath';

/**
 * Resolves PF/ESI/PT/LWF amounts against a workspace's configured
 * StatutoryRule rows (spec §20). Nothing here is hard-coded per employee —
 * every rate/slab is read from the database row that was active for the
 * given financial year, so a rate change never touches this file and a
 * historical run always re-resolves against the SAME rule version it was
 * calculated with (the rule's `effectiveFrom`/`effectiveTo` window, not
 * "whatever the current row says").
 */

export function financialYearFor(period: string, fyStartMonth: number): string {
  const [year, month] = period.split('-').map(Number);
  const fyStartYear = month >= fyStartMonth ? year : year - 1;
  return `${fyStartYear}-${fyStartYear + 1}`;
}

export async function getActiveRule(
  workspaceId: any, type: StatutoryRuleType, financialYear: string, state?: string | null
): Promise<IStatutoryRule | null> {
  const filter: Record<string, any> = { workspaceId, type, financialYear, isActive: true, isDeleted: false };
  if (type === 'PT') filter.state = state || null;
  return StatutoryRule.findOne(filter).sort({ effectiveFrom: -1 }).lean() as any;
}

export interface StatutoryResolutionResult {
  employeeAmount: number;
  employerAmount: number;
  ruleId: any | null;
  isVerified: boolean;
}

/** PF/ESI/LWF — flat rate (or flat amount for LWF) with an optional wage ceiling. */
export function resolveFlatRateAmount(rule: IStatutoryRule | null, wage: number): StatutoryResolutionResult {
  if (!rule) return { employeeAmount: 0, employerAmount: 0, ruleId: null, isVerified: false };
  if (rule.type === 'LWF') {
    return {
      employeeAmount: rule.fixedEmployeeAmount || 0,
      employerAmount: rule.fixedEmployerAmount || 0,
      ruleId: (rule as any)._id, isVerified: rule.isVerified,
    };
  }
  const cappedWage = rule.wageCeiling != null ? Math.min(wage, rule.wageCeiling) : wage;
  return {
    employeeAmount: percentOf(cappedWage, rule.employeeRatePercent || 0),
    employerAmount: percentOf(cappedWage, rule.employerRatePercent || 0),
    ruleId: (rule as any)._id, isVerified: rule.isVerified,
  };
}

/** PT — monthly gross-salary slab lookup (a flat per-slab amount, not a %, matching how Indian PT slabs are published). */
export function resolvePtAmount(rule: IStatutoryRule | null, monthlyGross: number): StatutoryResolutionResult {
  if (!rule || !rule.slabs?.length) return { employeeAmount: 0, employerAmount: 0, ruleId: null, isVerified: false };
  const slab = rule.slabs.find((s) => s.uptoAmount == null || monthlyGross <= s.uptoAmount) || rule.slabs[rule.slabs.length - 1];
  return { employeeAmount: slab.amount, employerAmount: 0, ruleId: (rule as any)._id, isVerified: rule.isVerified };
}

/**
 * Seeds standard, commonly-published India statutory rates for a workspace
 * that has none configured yet, so the module is usable out of the box.
 * These are a STARTING POINT, not a compliance guarantee — every seeded
 * row is created with `isVerified: false` and `notes` says so; a
 * payroll/compliance specialist should review and mark each rule verified
 * (spec §20) before relying on it for a live payroll run.
 */
/**
 * Seeds the standard PF / ESI / LWF / PT reference rules. Rows are UNVERIFIED defaults: check them against the
 * current government notification for your state before relying on them. With `refresh: true`, rules that were seeded
 * earlier and never verified are retired first (so an outdated seed can be replaced) while verified ones are kept.
 * Missing rules are filled in one by one (type + state), so nothing a human verified or added is ever duplicated.
 */
export async function seedDefaultStatutoryRules(workspaceId: any, financialYear: string, actorId: any, actorModel: 'User' | 'TeamMember', opts: { refresh?: boolean } = {}) {
  let retired = 0;
  if (opts.refresh) {
    const r = await StatutoryRule.updateMany({ workspaceId, financialYear, isDeleted: false, isVerified: false }, { $set: { isDeleted: true } });
    retired = r.modifiedCount || 0;
  }

  const effectiveFrom = new Date(`${financialYear.split('-')[0]}-04-01`);
  const common = { workspaceId, financialYear, effectiveFrom, isActive: true, isVerified: false, createdBy: actorId, createdByModel: actorModel };
  const seedNote = 'Seeded default — verify against current government rates before production use (spec §20).';

  const rows: any[] = [
    { ...common, type: 'PF', employeeRatePercent: 12, employerRatePercent: 12, wageCeiling: 15000, notes: seedNote },
    { ...common, type: 'ESI', employeeRatePercent: 0.75, employerRatePercent: 3.25, wageCeiling: 21000, notes: `${seedNote} The ceiling is an eligibility threshold: above it ESI doesn't apply.` },
    { ...common, type: 'LWF', fixedEmployeeAmount: 20, fixedEmployerAmount: 40, notes: `${seedNote} LWF is state-specific (amount and frequency differ); edit for your state.` },
    {
      // Karnataka (in force from 1 Apr 2025): nothing below Rs 25,000; Rs 200 a month at Rs 25,000 and above, Rs 300 in February (Rs 2,500 a year).
      ...common, type: 'PT', state: 'Karnataka',
      slabs: [
        { uptoAmount: 24999, amount: 0 },
        { uptoAmount: null, amount: 200 },
      ],
      notes: `${seedNote} The Rs 200 slab is Rs 300 in February (Rs 2,500 a year); a flat monthly amount can't express that, so add the extra Rs 100 for February yourself.`,
    },
    {
      // Maharashtra, MEN's slab. Women: nil up to Rs 25,000, then Rs 200. The top slab is Rs 300 in February.
      ...common, type: 'PT', state: 'Maharashtra',
      slabs: [
        { uptoAmount: 7500, amount: 0 },
        { uptoAmount: 10000, amount: 175 },
        { uptoAmount: null, amount: 200 },
      ],
      notes: `${seedNote} This is the men's slab. Women: nil up to Rs 25,000, then Rs 200. The Rs 200 slab is Rs 300 in February (Rs 2,500 a year).`,
    },
  ];

  const existing = await StatutoryRule.find({ workspaceId, financialYear, isDeleted: false }).select('type state').lean();
  const have = new Set(existing.map((e: any) => `${e.type}|${e.state || ''}`));
  const toInsert = rows.filter((r) => !have.has(`${r.type}|${r.state || ''}`));
  if (toInsert.length) await StatutoryRule.insertMany(toInsert);
  return { seeded: toInsert.length > 0, count: toInsert.length, retired };
}

/**
 * Standard published TDS slabs for a financial year ("2026-2027"). FY 2025-26 onwards share one table (the Union
 * Budget 2026 left slabs unchanged): new regime nil to Rs 4L, 5% to 8L, 10% to 12L, 15% to 16L, 20% to 20L, 25% to
 * 24L, 30% above; standard deduction Rs 75,000; Section 87A rebate up to Rs 60,000 for taxable income up to Rs 12L
 * (with marginal relief just above). Older years fall back to the FY 2024-25 table. Still seeded as UNVERIFIED -
 * a payroll/compliance specialist must confirm before production use.
 */
export function defaultTaxSlabTemplates(financialYear: string) {
  const startYear = parseInt(financialYear.split('-')[0], 10);
  const modern = !Number.isNaN(startYear) && startYear >= 2025;
  const newRegime = modern
    ? {
        standardDeduction: 75000, rebateThreshold: 1200000, rebateMax: 60000, marginalRelief: true,
        slabs: [
          { fromAmount: 0, toAmount: 400000, ratePercent: 0 },
          { fromAmount: 400000, toAmount: 800000, ratePercent: 5 },
          { fromAmount: 800000, toAmount: 1200000, ratePercent: 10 },
          { fromAmount: 1200000, toAmount: 1600000, ratePercent: 15 },
          { fromAmount: 1600000, toAmount: 2000000, ratePercent: 20 },
          { fromAmount: 2000000, toAmount: 2400000, ratePercent: 25 },
          { fromAmount: 2400000, toAmount: null, ratePercent: 30 },
        ],
      }
    : {
        standardDeduction: 75000, rebateThreshold: 700000, rebateMax: 25000, marginalRelief: true,
        slabs: [
          { fromAmount: 0, toAmount: 300000, ratePercent: 0 },
          { fromAmount: 300000, toAmount: 700000, ratePercent: 5 },
          { fromAmount: 700000, toAmount: 1000000, ratePercent: 10 },
          { fromAmount: 1000000, toAmount: 1200000, ratePercent: 15 },
          { fromAmount: 1200000, toAmount: 1500000, ratePercent: 20 },
          { fromAmount: 1500000, toAmount: null, ratePercent: 30 },
        ],
      };
  const oldRegime = {
    standardDeduction: 50000, rebateThreshold: 500000, rebateMax: 12500, marginalRelief: false,
    slabs: [
      { fromAmount: 0, toAmount: 250000, ratePercent: 0 },
      { fromAmount: 250000, toAmount: 500000, ratePercent: 5 },
      { fromAmount: 500000, toAmount: 1000000, ratePercent: 20 },
      { fromAmount: 1000000, toAmount: null, ratePercent: 30 },
    ],
  };
  return { new: newRegime, old: oldRegime };
}

/**
 * Seeds the tax slabs for a financial year. With `refresh: true` it first retires slabs that were seeded earlier
 * and never verified (so an outdated seed - e.g. one with no Section 87A rebate - can be replaced) while leaving
 * anything a human marked verified or edited untouched.
 */
export async function seedDefaultTaxSlabs(workspaceId: any, financialYear: string, actorId: any, actorModel: 'User' | 'TeamMember', opts: { refresh?: boolean } = {}) {
  let retired = 0;
  if (opts.refresh) {
    const r = await TaxSlab.updateMany({ workspaceId, financialYear, isDeleted: false, isVerified: false }, { $set: { isDeleted: true } });
    retired = r.modifiedCount || 0;
  }
  const effectiveFrom = new Date(`${financialYear.split('-')[0]}-04-01`);
  const common = { workspaceId, financialYear, effectiveFrom, isActive: true, isVerified: false, cessPercent: 4, createdBy: actorId, createdByModel: actorModel };
  const t = defaultTaxSlabTemplates(financialYear);

  const rows = [
    { ...common, regime: 'new', ...t.new },
    { ...common, regime: 'old', ...t.old },
  ];

  // Per regime: only fill in what is missing, so a slab a human verified/edited is never overwritten, and a refresh
  // can replace just the outdated one. With nothing retired this still seeds nothing when slabs already exist.
  const have = new Set((await TaxSlab.find({ workspaceId, financialYear, isDeleted: false }).select('regime').lean()).map((s: any) => s.regime));
  const toInsert = rows.filter((r) => !have.has(r.regime));
  if (toInsert.length) await TaxSlab.insertMany(toInsert);
  return { seeded: toInsert.length > 0, count: toInsert.length, retired };
}
