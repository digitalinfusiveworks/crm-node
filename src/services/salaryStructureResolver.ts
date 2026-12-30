import { ISalaryComponent } from '../models/SalaryComponent';
import { percentOf, statutoryAmount, sumMoney, toPaise, toRupees } from '../utils/payrollMath';

/**
 * Turns a structure version's component list + a target monthly CTC into
 * concrete monthly rupee amounts — the "Salary changes must create new
 * effective-dated versions" step (spec §3.6) that produces what gets
 * frozen onto `EmployeeSalary.components`.
 *
 * Components can depend on each other (HRA = 40% of Basic; PF = 12% of
 * Basic, capped) so resolution runs in passes: anything resolvable this
 * pass (fixed, % of CTC, or % of an already-resolved component) resolves;
 * repeat until nothing changes. A component whose dependency never
 * resolves (e.g. references a deleted component, or a formula with a
 * cyclic reference) is left at 0 and reported back as a warning rather
 * than throwing — the caller (controllers/salaryStructures.ts /
 * employeeSalary.ts) surfaces that to the user instead of silently
 * producing a wrong payslip.
 */

export interface ResolvedComponent {
  componentId: string;
  code: string;
  name: string;
  category: 'earning' | 'deduction' | 'employer_contribution';
  amount: number;
}

export interface ResolveResult {
  components: ResolvedComponent[];
  unresolvedCodes: string[];
  warnings: string[]; // non-fatal notes (e.g. a second balancing component, CTC not fully allocated)
}

const MAX_PASSES = 6;

export function resolveStructureComponents(
  structureComponents: Array<{ componentId: string; code: string; name: string; category: string }>,
  componentDefs: Map<string, ISalaryComponent>, // keyed by componentId string
  monthlyCTC: number
): ResolveResult {
  const resolved = new Map<string, number>(); // by code
  const codeByComponentId = new Map<string, string>();
  for (const sc of structureComponents) codeByComponentId.set(sc.componentId, sc.code);

  // A 'balancing' component (e.g. Special Allowance) absorbs whatever is left of CTC, so it can only be worked out
  // AFTER everything else has resolved. Keep it out of the dependency passes.
  const isBalancing = (sc: { componentId: string }) => componentDefs.get(sc.componentId)?.calculationMethod === 'balancing';
  const balancing = structureComponents.filter(isBalancing);
  let remaining = structureComponents.filter((sc) => !isBalancing(sc));
  for (let pass = 0; pass < MAX_PASSES && remaining.length; pass++) {
    const stillUnresolved: typeof remaining = [];
    for (const sc of remaining) {
      const def = componentDefs.get(sc.componentId);
      if (!def) { stillUnresolved.push(sc); continue; }

      const amount = tryResolveOne(def, resolved, codeByComponentId, monthlyCTC);
      if (amount === null) { stillUnresolved.push(sc); continue; }
      resolved.set(sc.code, amount);
    }
    if (stillUnresolved.length === remaining.length) break; // no progress this pass — stop early
    remaining = stillUnresolved;
  }

  const warnings: string[] = [];
  if (balancing.length) {
    const sumOf = (cat: string) => structureComponents
      .filter((sc) => sc.category === cat && !isBalancing(sc))
      .reduce((s, sc) => s + toPaise(resolved.get(sc.code) ?? 0), 0);
    const leftover = Math.max(0, toPaise(monthlyCTC) - sumOf('earning') - sumOf('employer_contribution'));
    balancing.forEach((sc, i) => resolved.set(sc.code, i === 0 ? toRupees(leftover) : 0));
    if (balancing.length > 1) warnings.push(`Only one balancing component is used; "${balancing.slice(1).map((b) => b.code).join(', ')}" was set to 0.`);
    if (toPaise(monthlyCTC) - sumOf('earning') - sumOf('employer_contribution') < 0) {
      warnings.push('Earnings and employer contributions already exceed monthly CTC, so the balancing component is 0.');
    }
  }

  const components: ResolvedComponent[] = structureComponents.map((sc) => ({
    componentId: sc.componentId,
    code: sc.code,
    name: sc.name,
    category: sc.category as ResolvedComponent['category'],
    amount: resolved.get(sc.code) ?? 0,
  }));

  return { components, unresolvedCodes: remaining.map((r) => r.code), warnings };
}

function tryResolveOne(
  def: ISalaryComponent,
  resolved: Map<string, number>,
  codeByComponentId: Map<string, string>,
  monthlyCTC: number
): number | null {
  switch (def.calculationMethod) {
    case 'fixed':
      return def.fixedAmount ?? 0;

    case 'percentage': {
      if (!def.percentageOfComponentId) {
        return percentOf(monthlyCTC, def.percentageValue ?? 0);
      }
      const baseCode = codeByComponentId.get(String(def.percentageOfComponentId));
      if (!baseCode || !resolved.has(baseCode)) return null;
      return percentOf(resolved.get(baseCode)!, def.percentageValue ?? 0);
    }

    case 'statutory_percentage': {
      let baseAmount: number | undefined = monthlyCTC;
      if (def.percentageOfComponentId) {
        const baseCode = codeByComponentId.get(String(def.percentageOfComponentId));
        baseAmount = baseCode ? resolved.get(baseCode) : undefined;
      }
      if (baseAmount === undefined) return null;
      // ESI's Rs 21,000 is an ELIGIBILITY threshold: above it the employee is not covered at all (amount 0), it is
      // not a cap on the wage the rate applies to. PF-style ceilings below ARE caps (rate applies to min(wage, ceiling)).
      if (def.statutoryType === 'ESI' && def.statutoryWageCeiling != null) {
        return baseAmount > def.statutoryWageCeiling ? 0 : percentOf(baseAmount, def.percentageValue ?? 0);
      }
      return statutoryAmount(baseAmount, def.percentageValue ?? 0, def.statutoryWageCeiling);
    }

    case 'balancing':
      return null; // resolved after the dependency passes (see above)

    case 'formula':
      return evaluateFormula(def.formulaExpression || '', resolved, monthlyCTC);

    default:
      return 0;
  }
}

/**
 * Minimal, safe arithmetic evaluator — supports +, -, *, /, parentheses,
 * numeric literals, and component codes as variables (resolved from
 * `resolved`, or `CTC` for monthly CTC). No `eval`/`Function` — a
 * hand-rolled shunting-yard-lite parser so a malicious formula string can
 * never execute arbitrary JS.
 */
function evaluateFormula(expr: string, resolved: Map<string, number>, monthlyCTC: number): number | null {
  const tokens = expr.match(/[A-Za-z_][A-Za-z0-9_]*|\d+(\.\d+)?|[()+\-*/]/g);
  if (!tokens) return null;

  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseExpr(): number | null {
    let left = parseTerm();
    if (left === null) return null;
    while (peek() === '+' || peek() === '-') {
      const op = next();
      const right = parseTerm();
      if (right === null) return null;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }
  function parseTerm(): number | null {
    let left = parseFactor();
    if (left === null) return null;
    while (peek() === '*' || peek() === '/') {
      const op = next();
      const right = parseFactor();
      if (right === null) return null;
      left = op === '*' ? left * right : (right === 0 ? 0 : left / right);
    }
    return left;
  }
  function parseFactor(): number | null {
    const tok = next();
    if (tok === undefined) return null;
    if (tok === '(') {
      const val = parseExpr();
      if (peek() === ')') next();
      return val;
    }
    if (/^\d/.test(tok)) return parseFloat(tok);
    if (tok === 'CTC') return monthlyCTC;
    if (resolved.has(tok)) return resolved.get(tok)!;
    return null; // unresolved variable — dependency not ready yet
  }

  const result = parseExpr();
  return pos === tokens.length ? result : null; // reject trailing garbage
}

export function totalsByCategory(components: ResolvedComponent[]): { earnings: number; deductions: number; employerContributions: number } {
  return {
    earnings: sumMoney(components.filter((c) => c.category === 'earning').map((c) => c.amount)),
    deductions: sumMoney(components.filter((c) => c.category === 'deduction').map((c) => c.amount)),
    employerContributions: sumMoney(components.filter((c) => c.category === 'employer_contribution').map((c) => c.amount)),
  };
}
