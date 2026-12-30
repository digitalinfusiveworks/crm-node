/**
 * How a leave type is given to people:
 *   monthly — 1/12th of the yearly number on each month (casual, sick, earned)
 *   yearly  — all at once (marriage, maternity, paternity, birthday, optional …)
 *   flexi   — a yearly quota that can only be spent on holidays tagged "flexi"
 * Pure functions, so every place that creates or tops up a balance agrees.
 */
export const CREDIT_MODES = ['monthly', 'yearly', 'flexi'] as const;
export type CreditMode = (typeof CREDIT_MODES)[number];

export interface CreditTypeLike { name?: string; isSystemDefault?: boolean; creditMode?: string | null }

/** Types saved before creditMode existed are recognised by their name. */
export function creditModeOf(type: CreditTypeLike): CreditMode {
  if (type.isSystemDefault) return 'monthly';
  if (CREDIT_MODES.includes(type.creditMode as CreditMode)) return type.creditMode as CreditMode;
  const name = String(type.name ?? '');
  if (/flexi/i.test(name)) return 'flexi';
  return /\b(casual|sick|earned)\b/i.test(name) ? 'monthly' : 'yearly';
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The next month's share. Twelve of these add up to exactly `daysPerYear` (no 9.96 for 10 days). */
export function nextMonthlyShare(daysPerYear: number, monthsAlreadyCredited: number): number {
  const k = Math.min(11, Math.max(0, monthsAlreadyCredited));
  return round2(round2((daysPerYear * (k + 1)) / 12) - round2((daysPerYear * k) / 12));
}
