/**
 * Resolver additions: ESI is an eligibility THRESHOLD (not a wage cap), and a balancing component absorbs the rest of CTC.
 */
import { resolveStructureComponents, totalsByCategory } from '../../../src/services/salaryStructureResolver';

const sc = (componentId: string, code: string, category = 'earning') => ({ componentId, code, name: code, category });
const defs = (o: Record<string, any>) => new Map(Object.entries(o)) as any;
const esi = { calculationMethod: 'statutory_percentage', statutoryType: 'ESI', percentageValue: 0.75, statutoryWageCeiling: 21000 };

describe('services/salaryStructureResolver — ESI threshold', () => {
  it('TC-UNIT-RES2-001 [was a bug] above Rs 21,000 an employee is not ESI-eligible at all: amount 0 (was 0.75% of 21,000)', () => {
    const r = resolveStructureComponents([sc('esi', 'ESI', 'deduction')], defs({ esi }), 30000);
    expect(r.components[0].amount).toBe(0);
  });

  it('TC-UNIT-RES2-002 at or below the threshold the rate applies to the whole wage', () => {
    expect(resolveStructureComponents([sc('esi', 'ESI', 'deduction')], defs({ esi }), 20000).components[0].amount).toBe(150);
    expect(resolveStructureComponents([sc('esi', 'ESI', 'deduction')], defs({ esi }), 21000).components[0].amount).toBe(157.5);
  });

  it('TC-UNIT-RES2-003 PF keeps its cap semantics: 12% of min(wage, ceiling)', () => {
    const pf = { calculationMethod: 'statutory_percentage', statutoryType: 'PF', percentageValue: 12, statutoryWageCeiling: 15000 };
    expect(resolveStructureComponents([sc('pf', 'PF', 'deduction')], defs({ pf }), 40000).components[0].amount).toBe(1800);
  });
});

describe('services/salaryStructureResolver — balancing component', () => {
  const structure = [sc('basic', 'BASIC'), sc('hra', 'HRA'), sc('epf', 'EPF', 'employer_contribution'), sc('spl', 'SPECIAL')];
  const d = defs({
    basic: { calculationMethod: 'percentage', percentageValue: 40 },
    hra: { calculationMethod: 'percentage', percentageValue: 50, percentageOfComponentId: 'basic' },
    epf: { calculationMethod: 'fixed', fixedAmount: 1800 },
    spl: { calculationMethod: 'balancing' },
  });

  it('TC-UNIT-RES2-010 the balancing earning makes earnings + employer contributions add up to monthly CTC', () => {
    const r = resolveStructureComponents(structure, d, 100000);
    const by = Object.fromEntries(r.components.map((c) => [c.code, c.amount]));
    expect(by).toMatchObject({ BASIC: 40000, HRA: 20000, EPF: 1800, SPECIAL: 38200 });
    const t = totalsByCategory(r.components);
    expect(t.earnings + t.employerContributions).toBe(100000);
    expect(r.unresolvedCodes).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('TC-UNIT-RES2-011 it never goes negative: if the rest already exceeds CTC it is 0 and a warning explains why', () => {
    const r = resolveStructureComponents(structure, d, 2000); // 800 + 400 + fixed 1,800 employer PF > 2,000
    expect(r.components.find((c) => c.code === 'SPECIAL')!.amount).toBe(0);
    expect(r.warnings.join(' ')).toMatch(/exceed monthly CTC/i);
  });

  it('TC-UNIT-RES2-012 only one balancing component is used', () => {
    const two = [...structure, sc('spl2', 'OTHER')];
    const r = resolveStructureComponents(two, defs({ ...Object.fromEntries(d), spl2: { calculationMethod: 'balancing' } }), 100000);
    expect(r.components.find((c) => c.code === 'OTHER')!.amount).toBe(0);
    expect(r.warnings.join(' ')).toMatch(/only one balancing/i);
  });
});
