import type { RoundingMode } from './types';

/** Decimal places for a currency, from the runtime's currency data (0, 2 and 3 are all handled). */
export function currencyExponent(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch { return 2; }
}

export const MICRO = 1_000_000n;

/** Rates are stored as percent with at most 4 decimals; this returns them as an exact integer in 1e-4 percent. */
export function rateUnits(ratePercent: number): bigint {
  return BigInt(Math.round(ratePercent * 10000));
}

/** Divides a non-negative numerator by a positive denominator and rounds to an integer. */
export function roundDiv(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  const quotient = numerator / denominator;
  const twice = (numerator % denominator) * 2n;
  if (twice > denominator) return quotient + 1n;
  if (twice < denominator) return quotient;
  return mode === 'half_up' || quotient % 2n !== 0n ? quotient + 1n : quotient;
}

/** Minimal exact fraction, enough to back a tax-inclusive price out of its components. */
export interface Fraction { num: bigint; den: bigint }
export const fraction = (num: bigint, den: bigint = 1n): Fraction => ({ num, den });
export const addFractions = (a: Fraction, b: Fraction): Fraction => ({ num: a.num * b.den + b.num * a.den, den: a.den * b.den });
export const mulFractions = (a: Fraction, b: Fraction): Fraction => ({ num: a.num * b.num, den: a.den * b.den });

/** Parse the decimal representation of a numeric input before doing monetary arithmetic. */
export function decimalFraction(value: number): Fraction {
  const [digits, exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole, decimals = ''] = digits.split('.');
  const scale = Number(exponent) - decimals.length;
  const fixed = BigInt(whole + decimals);
  return scale >= 0 ? fraction(fixed * 10n ** BigInt(scale)) : fraction(fixed, 10n ** BigInt(-scale));
}
