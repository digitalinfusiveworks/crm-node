/**
 * Money helpers for the Payroll module — same integer-paise technique as
 * `utils/quotationMath.ts` (spec §16 "Calculation must be deterministic").
 * All intermediate math happens in integer paise; only the final display/
 * storage value is converted back, so repeated proration/percentage math
 * never accumulates floating-point drift across a large payroll run.
 */

const PAISE = 100;

export function toPaise(rupees: number): number {
  return Math.round(rupees * PAISE);
}

export function toRupees(paise: number): number {
  return Math.round(paise) / PAISE;
}

export type RoundingRule = 'nearest' | 'up' | 'down' | 'none';

/** Rounds a rupee amount per the workspace's configured rounding rule. */
export function applyRounding(amount: number, rule: RoundingRule, decimalPlaces: number): number {
  if (rule === 'none') return roundToDecimals(amount, decimalPlaces);
  const factor = decimalPlaces === 0 ? 1 : Math.pow(10, decimalPlaces);
  // Snap away binary floating-point noise first (1234.56 * 100 = 123456.00000000001 would otherwise ceil to 123457).
  const scaled = Math.round(amount * factor * 1e6) / 1e6;
  const rounded = rule === 'up' ? Math.ceil(scaled) : rule === 'down' ? Math.floor(scaled) : Math.round(scaled);
  return rounded / factor;
}

function roundToDecimals(amount: number, decimalPlaces: number): number {
  const factor = Math.pow(10, decimalPlaces);
  return Math.round(amount * factor) / factor;
}

/** amount * (numeratorDays / denominatorDays), computed in paise, never negative, never > amount. */
export function prorate(amount: number, numeratorDays: number, denominatorDays: number): number {
  if (denominatorDays <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, numeratorDays / denominatorDays));
  return toRupees(Math.round(toPaise(amount) * ratio));
}

/** Sum an array of rupee amounts using paise-precision intermediate math. */
export function sumMoney(amounts: number[]): number {
  return toRupees(amounts.reduce((sum, a) => sum + toPaise(a || 0), 0));
}

/** percent% of base, e.g. percentOf(50000, 40) -> 20000 (HRA at 40% of Basic). */
export function percentOf(base: number, percent: number): number {
  return toRupees(Math.round((toPaise(base) * percent) / 100));
}

/**
 * Statutory percentage with a wage ceiling — e.g. PF: 12% of min(basicWage, 15000).
 * `ceiling` of null/undefined means uncapped.
 */
export function statutoryAmount(wage: number, ratePercent: number, ceiling?: number | null): number {
  const cappedWage = ceiling != null ? Math.min(wage, ceiling) : wage;
  return percentOf(cappedWage, ratePercent);
}
