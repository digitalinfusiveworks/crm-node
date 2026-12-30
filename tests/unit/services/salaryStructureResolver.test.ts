/**
 * Salary structure resolution: fixed / percentage-of-CTC / percentage-of-
 * component / statutory with wage ceiling / safe formula evaluation, with
 * dependencies resolved over several passes and cycles left unresolved.
 */
import { resolveStructureComponents, totalsByCategory } from '../../../src/services/salaryStructureResolver';

const sc = (componentId: string, code: string, category = 'earning') => ({ componentId, code, name: code, category });
const defs = (o: Record<string, any>) => new Map(Object.entries(o)) as any;

describe('services/salaryStructureResolver', () => {
  it('TC-UNIT-SALRES-001 resolves a typical Indian structure with dependencies in any order', () => {
    const structure = [sc('hra', 'HRA'), sc('basic', 'BASIC'), sc('pf', 'PF', 'deduction'), sc('epf', 'EPF', 'employer_contribution'), sc('spl', 'SPECIAL'), sc('fix', 'FIXED')];
    const r = resolveStructureComponents(structure, defs({
      basic: { calculationMethod: 'percentage', percentageValue: 50 },
      hra: { calculationMethod: 'percentage', percentageValue: 40, percentageOfComponentId: 'basic' },
      pf: { calculationMethod: 'statutory_percentage', percentageValue: 12, percentageOfComponentId: 'basic', statutoryWageCeiling: 15000 },
      epf: { calculationMethod: 'statutory_percentage', percentageValue: 12 },
      spl: { calculationMethod: 'formula', formulaExpression: 'CTC - (BASIC + HRA) * 1 / 1' },
      fix: { calculationMethod: 'fixed', fixedAmount: 1250 },
    }), 100000);
    const by = Object.fromEntries(r.components.map((c) => [c.code, c.amount]));
    expect(by).toMatchObject({ BASIC: 50000, HRA: 20000, SPECIAL: 30000, FIXED: 1250 });
    expect(by.PF).toBeGreaterThan(0);
    expect(by.PF).toBeLessThanOrEqual(1800); // capped by the 15k wage ceiling
    expect(r.unresolvedCodes).toEqual([]);
    const totals = totalsByCategory(r.components);
    expect(totals.earnings).toBe(101250);
    expect(totals.deductions).toBe(by.PF);
    expect(totals.employerContributions).toBe(by.EPF);
  });

  it('TC-UNIT-SALRES-002 formulas: parentheses, division by zero, unknown variables and trailing garbage', () => {
    const run = (formulaExpression: string) => resolveStructureComponents([sc('b', 'BASIC'), sc('x', 'X')], defs({
      b: { calculationMethod: 'fixed', fixedAmount: 100 },
      x: { calculationMethod: 'formula', formulaExpression },
    }), 1000);
    expect(run('(BASIC + 50) * 2').components[1].amount).toBe(300);
    expect(run('BASIC / 0').components[1].amount).toBe(0);
    expect(run('BASIC - 10 - 5').components[1].amount).toBe(85);
    expect(run('NOPE * 2').unresolvedCodes).toEqual(['X']);
    expect(run('BASIC 2').unresolvedCodes).toEqual(['X']);
    expect(run('').unresolvedCodes).toEqual(['X']);
    expect(run('BASIC +').unresolvedCodes).toEqual(['X']);
  });

  it('TC-UNIT-SALRES-003 circular or missing definitions stay unresolved at 0; unknown methods are 0', () => {
    const r = resolveStructureComponents([sc('a', 'A'), sc('b', 'B'), sc('c', 'C'), sc('d', 'D'), sc('e', 'E')], defs({
      a: { calculationMethod: 'percentage', percentageValue: 10, percentageOfComponentId: 'b' },
      b: { calculationMethod: 'percentage', percentageValue: 10, percentageOfComponentId: 'a' },
      d: { calculationMethod: 'mystery' },
      e: { calculationMethod: 'statutory_percentage', percentageValue: 12, percentageOfComponentId: 'zzz' },
    }), 1000);
    expect(r.unresolvedCodes.sort()).toEqual(['A', 'B', 'C', 'E']);
    expect(r.components.find((c) => c.code === 'D')!.amount).toBe(0);
    expect(r.components.find((c) => c.code === 'A')!.amount).toBe(0);
  });
});
