import { Request, Response } from 'express';
import StatutoryRule, { STATUTORY_RULE_TYPES } from '../models/StatutoryRule';
import TaxSlab, { TAX_REGIMES } from '../models/TaxSlab';
import SalaryComponent from '../models/SalaryComponent';
import PayrollConfiguration from '../models/PayrollConfiguration';
import { seedDefaultStatutoryRules, seedDefaultTaxSlabs, financialYearFor } from '../services/statutoryCalculationService';
import { currentActor, isOwnerOrAdmin, resolveActorName, writePayrollAudit } from '../services/payrollHelpers';

// ─── Statutory Rules (PF/ESI/PT/LWF) — spec §20 ─────────────────────────
export async function listStatutoryRules(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { type, financialYear } = req.query;
    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (type) filter.type = type;
    if (financialYear) filter.financialYear = financialYear;
    const rules = await StatutoryRule.find(filter).sort({ financialYear: -1, type: 1 }).lean();
    res.json({ rules });
  } catch (err: any) {
    console.error('[statutoryRules/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Checks a rule's numbers before they are saved. Returns the first problem as a plain sentence, or null if fine.
 * PT slabs must read like a table an admin can follow: amounts rising by "up to" limit, only the LAST slab open-ended.
 */
function validateRuleShape(type: string, r: any): string | null {
  const num = (v: any) => (v === null || v === undefined || v === '' ? null : Number(v));
  const pct = (v: any) => { const n = num(v); return n === null || (Number.isFinite(n) && n >= 0 && n <= 100); };
  const amt = (v: any) => { const n = num(v); return n === null || (Number.isFinite(n) && n >= 0 && n < 1e9); };
  if (!pct(r.employeeRatePercent) || !pct(r.employerRatePercent)) return 'Rates must be percentages between 0 and 100';
  if (!amt(r.wageCeiling) || !amt(r.fixedEmployeeAmount) || !amt(r.fixedEmployerAmount)) return 'Amounts must be numbers of 0 or more';
  if ((type === 'PF' || type === 'ESI') && num(r.employeeRatePercent) === null && num(r.employerRatePercent) === null) return `Enter an employee and/or employer rate for ${type}`;
  if (type === 'LWF' && num(r.fixedEmployeeAmount) === null && num(r.fixedEmployerAmount) === null) return 'Enter the employee and/or employer LWF amount';
  if (type === 'PT') {
    const slabs = Array.isArray(r.slabs) ? r.slabs : [];
    if (!slabs.length) return 'Add at least one slab (monthly salary limit and the tax for it)';
    let prev = -1;
    for (let i = 0; i < slabs.length; i++) {
      const upto = num(slabs[i].uptoAmount); const amount = num(slabs[i].amount);
      if (amount === null || !Number.isFinite(amount) || amount < 0) return `Slab ${i + 1}: the tax amount must be 0 or more`;
      const last = i === slabs.length - 1;
      if (last) { if (upto !== null) return 'The last slab must have no upper limit (leave "up to" empty): it covers every salary above the previous limit'; }
      else {
        if (upto === null || !Number.isFinite(upto) || upto <= 0) return `Slab ${i + 1}: enter the salary limit it runs up to`;
        if (upto <= prev) return `Slab ${i + 1}: its limit must be higher than the slab before it`;
        prev = upto;
      }
    }
  }
  return null;
}

/** Strings from a form -> numbers, so Mongo stores numbers. */
function cleanSlabs(slabs: any): { uptoAmount: number | null; amount: number }[] {
  return (Array.isArray(slabs) ? slabs : []).map((s: any) => ({
    uptoAmount: s.uptoAmount === null || s.uptoAmount === undefined || s.uptoAmount === '' ? null : Number(s.uptoAmount),
    amount: Number(s.amount),
  }));
}

export async function createStatutoryRule(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { type, state, financialYear, employeeRatePercent, employerRatePercent, wageCeiling, fixedEmployeeAmount, fixedEmployerAmount, slabs, effectiveFrom, notes } = req.body;

    if (!STATUTORY_RULE_TYPES.includes(type)) { res.status(400).json({ message: `type must be one of ${STATUTORY_RULE_TYPES.join(', ')}` }); return; }
    if (!financialYear || !effectiveFrom) { res.status(400).json({ message: 'financialYear and effectiveFrom are required' }); return; }
    if (type === 'PT' && !String(state || '').trim()) { res.status(400).json({ message: 'state is required for a PT rule' }); return; }
    if (Number.isNaN(new Date(effectiveFrom).getTime())) { res.status(400).json({ message: 'effectiveFrom is not a valid date' }); return; }
    const cleanState = type === 'PT' ? String(state).trim() : null;
    const problem = validateRuleShape(type, { employeeRatePercent, employerRatePercent, wageCeiling, fixedEmployeeAmount, fixedEmployerAmount, slabs });
    if (problem) { res.status(400).json({ message: problem }); return; }

    // Two live rules for the same thing (e.g. two PT Karnataka rows) would be ambiguous — edit the existing one instead.
    const dup = await StatutoryRule.findOne({
      workspaceId, type, financialYear, isDeleted: false,
      state: type === 'PT' ? new RegExp(`^${escapeRegex(cleanState as string)}$`, 'i') : null,
    }).select('_id').lean();
    if (dup) { res.status(409).json({ message: `A ${type}${cleanState ? ` (${cleanState})` : ''} rule already exists for ${financialYear} — edit that one instead.` }); return; }

    const actor = currentActor(req);
    const num = (v: any) => (v === null || v === undefined || v === '' ? null : Number(v));
    const rule = await StatutoryRule.create({
      workspaceId, type, state: cleanState, financialYear,
      employeeRatePercent: num(employeeRatePercent), employerRatePercent: num(employerRatePercent), wageCeiling: num(wageCeiling),
      fixedEmployeeAmount: num(fixedEmployeeAmount), fixedEmployerAmount: num(fixedEmployerAmount),
      slabs: type === 'PT' ? cleanSlabs(slabs) : [],
      effectiveFrom: new Date(effectiveFrom), isActive: true, isVerified: false, notes,
      createdBy: actor.id, createdByModel: actor.model,
    });

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({ workspaceId, entityType: 'StatutoryRule', entityId: rule._id, action: 'CREATE', after: rule.toObject(), actorId: actor.id, actorModel: actor.model, actorName });

    res.status(201).json({ message: 'Statutory rule created', rule });
  } catch (err: any) {
    console.error('[statutoryRules/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updateStatutoryRule(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const rule = await StatutoryRule.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!rule) { res.status(404).json({ message: 'Statutory rule not found' }); return; }

    const before = rule.toObject();
    const fields = ['employeeRatePercent', 'employerRatePercent', 'wageCeiling', 'fixedEmployeeAmount', 'fixedEmployerAmount', 'slabs', 'isActive', 'isVerified', 'notes', 'effectiveFrom', 'effectiveTo'];
    const numericFields = ['employeeRatePercent', 'employerRatePercent', 'wageCeiling', 'fixedEmployeeAmount', 'fixedEmployerAmount'];
    const patch: Record<string, any> = {};
    for (const f of fields) if (req.body[f] !== undefined) patch[f] = req.body[f];
    for (const f of numericFields) if (f in patch) patch[f] = patch[f] === null || patch[f] === '' ? null : Number(patch[f]);
    for (const f of ['effectiveFrom', 'effectiveTo']) {
      if (f in patch) {
        if (patch[f] === null || patch[f] === '') { if (f === 'effectiveFrom') { res.status(400).json({ message: 'effectiveFrom cannot be empty' }); return; } patch[f] = null; }
        else { patch[f] = new Date(patch[f]); if (Number.isNaN(patch[f].getTime())) { res.status(400).json({ message: `${f} is not a valid date` }); return; } }
      }
    }
    if ('slabs' in patch) patch.slabs = cleanSlabs(patch.slabs);
    // Validate the rule as it WOULD be after this edit (type and state can't be changed here).
    const problem = validateRuleShape(rule.type, { ...rule.toObject(), ...patch });
    if (problem) { res.status(400).json({ message: problem }); return; }
    for (const [f, v] of Object.entries(patch)) (rule as any)[f] = v;
    await rule.save();

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({ workspaceId, entityType: 'StatutoryRule', entityId: rule._id, action: 'UPDATE', before, after: rule.toObject(), actorId: actor.id, actorModel: actor.model, actorName });

    res.json({ message: 'Statutory rule updated', rule });
  } catch (err: any) {
    console.error('[statutoryRules/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function deleteStatutoryRule(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const rule = await StatutoryRule.findOneAndUpdate({ _id: req.params.id, workspaceId, isDeleted: false }, { $set: { isDeleted: true } }, { returnDocument: 'after' });
    if (!rule) { res.status(404).json({ message: 'Statutory rule not found' }); return; }
    res.json({ message: 'Statutory rule deleted' });
  } catch (err: any) {
    console.error('[statutoryRules/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** One-click seed of standard India defaults for the CURRENT financial year — see statutoryCalculationService for the "verify before production" caveat. */
export async function seedStatutoryRules(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const config = await PayrollConfiguration.findOne({ workspaceId }).lean();
    const financialYear = req.body?.financialYear || financialYearFor(`${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`, config?.financialYearStartMonth || 4);
    const actor = currentActor(req);
    const rules = await seedDefaultStatutoryRules(workspaceId, financialYear, actor.id, actor.model, { refresh: req.body?.refresh === true });
    // refresh: replace tax slabs that were seeded earlier and never verified (e.g. an outdated seed) with the current defaults.
    const slabs = await seedDefaultTaxSlabs(workspaceId, financialYear, actor.id, actor.model, { refresh: req.body?.refresh === true });
    res.json({ message: 'Default statutory rates seeded — review and mark verified before production use', financialYear, statutoryRulesSeeded: rules.count, statutoryRulesRetired: rules.retired, taxSlabsSeeded: slabs.count, taxSlabsRetired: slabs.retired });
  } catch (err: any) {
    console.error('[statutoryRules/seed]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/**
 * Cross-checks every PF/ESI/PT/LWF-typed SalaryComponent against the active
 * StatutoryRule for the given financial year and flags mismatches — PF/ESI/
 * PT/LWF amounts are still resolved from the frozen EmployeeSalary snapshot
 * (Phase 1-5 behavior, unchanged), so StatutoryRule is the reference an
 * admin reconciles those components against when rates change, rather than
 * a value silently overriding what employees are already assigned.
 */
export async function reconcileStatutoryComponents(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const config = await PayrollConfiguration.findOne({ workspaceId }).lean();
    const financialYear = String(req.query.financialYear || financialYearFor(`${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`, config?.financialYearStartMonth || 4));

    const [components, rules] = await Promise.all([
      SalaryComponent.find({ workspaceId, isDeleted: false, statutoryType: { $in: ['PF', 'ESI', 'PT', 'LWF'] } }).lean(),
      StatutoryRule.find({ workspaceId, financialYear, isActive: true, isDeleted: false }).lean(),
    ]);
    const ruleByType = new Map<string, any>();
    for (const r of rules) if (r.type !== 'PT') ruleByType.set(r.type, r);

    const mismatches = components.map((c: any) => {
      const rule = ruleByType.get(c.statutoryType);
      if (!rule) return { componentId: c._id, componentName: c.name, statutoryType: c.statutoryType, issue: `No active ${c.statutoryType} rule configured for ${financialYear}` };
      if (rule.type !== 'LWF' && c.percentageValue !== rule.employeeRatePercent) {
        return { componentId: c._id, componentName: c.name, statutoryType: c.statutoryType, issue: `Component rate ${c.percentageValue}% does not match the active rule's ${rule.employeeRatePercent}%`, ruleId: rule._id };
      }
      if (rule.wageCeiling != null && c.statutoryWageCeiling !== rule.wageCeiling) {
        return { componentId: c._id, componentName: c.name, statutoryType: c.statutoryType, issue: `Component wage ceiling ${c.statutoryWageCeiling} does not match the active rule's ${rule.wageCeiling}`, ruleId: rule._id };
      }
      return null;
    }).filter(Boolean);

    res.json({ financialYear, checkedCount: components.length, mismatches });
  } catch (err: any) {
    console.error('[statutoryRules/reconcile]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Tax Slabs (TDS) ─────────────────────────────────────────────────────
export async function listTaxSlabs(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { financialYear } = req.query;
    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (financialYear) filter.financialYear = financialYear;
    const slabs = await TaxSlab.find(filter).sort({ financialYear: -1, regime: 1 }).lean();
    res.json({ slabs });
  } catch (err: any) {
    console.error('[taxSlabs/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/**
 * Checks an income-tax slab set before it is saved; returns the first problem in plain words, or null.
 * The table has to be a clean staircase: starts at 0, every row begins where the previous one ends, only the LAST row is
 * open-ended. Anything else would silently mis-tax people (gaps are untaxed income, overlaps are taxed twice).
 */
function validateTaxSlabShape(r: any): string | null {
  const num = (v: any) => (v === null || v === undefined || v === '' ? null : Number(v));
  const inRange = (v: any, lo: number, hi: number) => { const n = num(v); return n !== null && Number.isFinite(n) && n >= lo && n <= hi; };
  if (!inRange(r.standardDeduction, 0, 1e9)) return 'Standard deduction must be 0 or more';
  if (!inRange(r.cessPercent, 0, 100)) return 'Cess must be a percentage between 0 and 100';
  if (!inRange(r.rebateThreshold ?? 0, 0, 1e10) || !inRange(r.rebateMax ?? 0, 0, 1e10)) return 'Rebate amounts must be 0 or more';
  if ((num(r.rebateMax) || 0) > 0 && !((num(r.rebateThreshold) || 0) > 0)) return 'A rebate needs an income limit: enter the taxable income up to which it applies';
  const slabs = Array.isArray(r.slabs) ? r.slabs : [];
  if (!slabs.length) return 'Add at least one tax slab';
  let expectedFrom = 0;
  for (let i = 0; i < slabs.length; i++) {
    const from = num(slabs[i].fromAmount); const to = num(slabs[i].toAmount); const rate = num(slabs[i].ratePercent);
    if (from === null || !Number.isFinite(from)) return `Slab ${i + 1}: "from" is missing`;
    if (from !== expectedFrom) return i === 0 ? 'The first slab must start at 0' : `Slab ${i + 1} must start where slab ${i} ends (${expectedFrom}) — there can be no gap or overlap`;
    if (rate === null || !Number.isFinite(rate) || rate < 0 || rate > 100) return `Slab ${i + 1}: the rate must be between 0 and 100`;
    const last = i === slabs.length - 1;
    if (last) { if (to !== null) return 'The last slab must have no upper limit (leave "to" empty): it covers all income above the previous slab'; }
    else {
      if (to === null || !Number.isFinite(to)) return `Slab ${i + 1}: enter where it ends`;
      if (to <= from) return `Slab ${i + 1}: "to" must be higher than "from"`;
      expectedFrom = to;
    }
  }
  return null;
}

function cleanTaxSlabs(slabs: any) {
  return (Array.isArray(slabs) ? slabs : []).map((s: any) => ({
    fromAmount: Number(s.fromAmount),
    toAmount: s.toAmount === null || s.toAmount === undefined || s.toAmount === '' ? null : Number(s.toAmount),
    ratePercent: Number(s.ratePercent),
  }));
}

export async function createTaxSlab(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { regime, financialYear, effectiveFrom, standardDeduction, cessPercent, slabs, rebateThreshold, rebateMax, marginalRelief } = req.body;
    if (!TAX_REGIMES.includes(regime)) { res.status(400).json({ message: `regime must be one of ${TAX_REGIMES.join(', ')}` }); return; }
    if (!financialYear || !effectiveFrom) { res.status(400).json({ message: 'financialYear and effectiveFrom are required' }); return; }
    if (Number.isNaN(new Date(effectiveFrom).getTime())) { res.status(400).json({ message: 'effectiveFrom is not a valid date' }); return; }
    const num = (v: any, d = 0) => (v === null || v === undefined || v === '' ? d : Number(v));
    const body = { standardDeduction: num(standardDeduction), cessPercent: num(cessPercent, 4), rebateThreshold: num(rebateThreshold), rebateMax: num(rebateMax), slabs };
    const problem = validateTaxSlabShape(body);
    if (problem) { res.status(400).json({ message: problem }); return; }
    if (await TaxSlab.exists({ workspaceId, regime, financialYear, isDeleted: false })) {
      res.status(409).json({ message: `A ${regime}-regime slab set already exists for ${financialYear} — edit that one instead.` });
      return;
    }
    const actor = currentActor(req);
    const slab = await TaxSlab.create({
      workspaceId, regime, financialYear, effectiveFrom: new Date(effectiveFrom),
      standardDeduction: body.standardDeduction, cessPercent: body.cessPercent, slabs: cleanTaxSlabs(slabs),
      rebateThreshold: body.rebateThreshold, rebateMax: body.rebateMax, marginalRelief: !!marginalRelief,
      isActive: true, isVerified: false, createdBy: actor.id, createdByModel: actor.model,
    });
    await writePayrollAudit({ workspaceId, entityType: 'TaxSlab', entityId: slab._id, action: 'CREATE', after: slab.toObject(), actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    res.status(201).json({ message: 'Tax slab created', slab });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A slab set for that regime and year already exists — edit it instead.' }); return; }
    console.error('[taxSlabs/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updateTaxSlab(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const slab = await TaxSlab.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!slab) { res.status(404).json({ message: 'Tax slab not found' }); return; }

    const before = slab.toObject();
    const fields = ['standardDeduction', 'slabs', 'cessPercent', 'rebateThreshold', 'rebateMax', 'marginalRelief', 'effectiveFrom', 'effectiveTo', 'isActive', 'isVerified'];
    const patch: Record<string, any> = {};
    for (const f of fields) if (req.body[f] !== undefined) patch[f] = req.body[f];
    for (const f of ['standardDeduction', 'cessPercent', 'rebateThreshold', 'rebateMax']) if (f in patch) patch[f] = patch[f] === null || patch[f] === '' ? 0 : Number(patch[f]);
    for (const f of ['effectiveFrom', 'effectiveTo']) {
      if (!(f in patch)) continue;
      if (patch[f] === null || patch[f] === '') { if (f === 'effectiveFrom') { res.status(400).json({ message: 'effectiveFrom cannot be empty' }); return; } patch[f] = null; }
      else { patch[f] = new Date(patch[f]); if (Number.isNaN(patch[f].getTime())) { res.status(400).json({ message: `${f} is not a valid date` }); return; } }
    }
    if ('slabs' in patch) patch.slabs = cleanTaxSlabs(patch.slabs);
    const problem = validateTaxSlabShape({ ...before, ...patch });
    if (problem) { res.status(400).json({ message: problem }); return; }

    // Changing the numbers of a slab set someone already verified means that verification no longer applies.
    const changedNumbers = ['standardDeduction', 'cessPercent', 'rebateThreshold', 'rebateMax', 'marginalRelief', 'slabs']
      .some((f) => f in patch && JSON.stringify(patch[f]) !== JSON.stringify((before as any)[f]));
    if (changedNumbers && patch.isVerified !== true) patch.isVerified = false;

    for (const [f, v] of Object.entries(patch)) (slab as any)[f] = v;
    await slab.save();
    const actor = currentActor(req);
    await writePayrollAudit({ workspaceId, entityType: 'TaxSlab', entityId: slab._id, action: 'UPDATE', before, after: slab.toObject(), actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    res.json({ message: 'Tax slab updated', slab });
  } catch (err: any) {
    console.error('[taxSlabs/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function deleteTaxSlab(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const slab = await TaxSlab.findOneAndUpdate({ _id: req.params.id, workspaceId, isDeleted: false }, { $set: { isDeleted: true } }, { returnDocument: 'after' });
    if (!slab) { res.status(404).json({ message: 'Tax slab not found' }); return; }
    const actor = currentActor(req);
    await writePayrollAudit({ workspaceId, entityType: 'TaxSlab', entityId: slab._id, action: 'DELETE', before: slab.toObject(), actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    res.json({ message: 'Tax slab deleted' });
  } catch (err: any) {
    console.error('[taxSlabs/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export { TAX_REGIMES };
