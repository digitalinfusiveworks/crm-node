/**
 * Upgrade pricing. Pure functions, no DB, unit-tested (tests/payments.test.ts).
 *
 * Decision (plan §1.6): upgrades are prorated IMMEDIATELY; downgrades wait
 * for the end of the period and are never refunded.
 *
 *   same interval, higher tier  → pay (new − old) × remaining / period now;
 *                                  period dates unchanged
 *   monthly → annual            → credit old × remaining / period, pay
 *                                  annual − credit now; a new 12-month period
 *                                  starts today
 *   during the trial            → nothing to pay; the tier switches and the
 *                                  first debit (day 31) is at the new price
 *
 * All amounts GST-exclusive; tax is added by the caller (tax.ts).
 */
import type { BillingInterval } from '../../config/plans';

export type ChangeKind = 'upgrade' | 'downgrade' | 'same';

export interface ChangeQuote {
  kind: ChangeKind;
  /** When the new plan takes effect. */
  effective: 'now' | 'period_end';
  /** GST-exclusive amount to charge now (0 for downgrades and trials). */
  chargeMinor: number;
  creditMinor: number;
  /** Set when the change restarts the billing period (monthly → annual). */
  newPeriodStart?: Date;
  newPeriodEnd?: Date;
  remainingFraction: number;
}

export interface CurrentPlanInput {
  priceMinor: number;
  interval: BillingInterval;
  tierRank: number;
  periodStart: Date;
  periodEnd: Date;
  trialing: boolean;
}

export interface TargetPlanInput {
  priceMinor: number;
  interval: BillingInterval;
  tierRank: number;
}

const INTERVAL_RANK: Record<BillingInterval, number> = { month: 0, year: 1 };

/** Days in the month of `d` (UTC). */
function daysInMonthUTC(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/**
 * `d` + `count` months/years. With `anchorDay` (the day the billing cycle started on) the result lands on that
 * day, clamped to the month's length: anchor 31 → 31 Jan, 28 Feb, 31 Mar, 30 Apr (F10). Without it the day of `d`
 * is kept, which is what drifts after a short month (31 Jan → 28 Feb → 28 Mar).
 */
export function addInterval(d: Date, interval: BillingInterval, count = 1, anchorDay?: number | null): Date {
  const next = new Date(d);
  const day = anchorDay && anchorDay >= 1 && anchorDay <= 31 ? anchorDay : d.getUTCDate();
  next.setUTCDate(1);
  if (interval === 'year') next.setUTCFullYear(next.getUTCFullYear() + count);
  else next.setUTCMonth(next.getUTCMonth() + count);
  next.setUTCDate(Math.min(day, daysInMonthUTC(next.getUTCFullYear(), next.getUTCMonth())));
  return next;
}

/** The day of month to anchor a cycle on: the stored anchor, else the day the cycle started. */
export function anchorDayOf(sub: { billingAnchorDay?: number | null }, cycleStart?: Date | null): number | undefined {
  if (sub.billingAnchorDay && sub.billingAnchorDay >= 1 && sub.billingAnchorDay <= 31) return sub.billingAnchorDay;
  return cycleStart ? cycleStart.getUTCDate() : undefined;
}

export interface LiveForTerm { status: string; billingType?: string; currentPeriodEnd?: Date | null }

/**
 * When a newly bought prepaid term starts, and whether it waits (F04). ONE function for the order preview and the finaliser.
 *   a PAID period still running   → starts when it ends, status 'scheduled'
 *   past due (in grace)           → starts where the unpaid period began (its currentPeriodEnd): grace days are
 *                                   not free; status 'active'
 *   expired / trial / nothing     → starts on the payment date
 */
export function prepaidTermStart(live: LiveForTerm | null | undefined, now: Date): { start: Date; status: 'active' | 'scheduled' } {
  const end = live?.currentPeriodEnd ? new Date(live.currentPeriodEnd) : null;
  if (live && end) {
    if (live.status === 'active' && end.getTime() > now.getTime()) return { start: end, status: 'scheduled' };
    if (live.status === 'past_due' && end.getTime() <= now.getTime()) return { start: end, status: 'active' };
  }
  return { start: now, status: 'active' };
}

export function remainingFraction(periodStart: Date, periodEnd: Date, now: Date): number {
  const total = periodEnd.getTime() - periodStart.getTime();
  if (total <= 0) return 0;
  const left = periodEnd.getTime() - now.getTime();
  return Math.min(1, Math.max(0, left / total));
}

/** Upgrade = higher tier, or same tier on a longer interval. Anything else is a downgrade. */
export function classifyChange(current: { tierRank: number; interval: BillingInterval }, target: { tierRank: number; interval: BillingInterval }): ChangeKind {
  if (current.tierRank === target.tierRank && current.interval === target.interval) return 'same';
  if (target.tierRank > current.tierRank && INTERVAL_RANK[target.interval] >= INTERVAL_RANK[current.interval]) return 'upgrade';
  if (target.tierRank === current.tierRank && INTERVAL_RANK[target.interval] > INTERVAL_RANK[current.interval]) return 'upgrade';
  if (target.tierRank > current.tierRank && INTERVAL_RANK[target.interval] < INTERVAL_RANK[current.interval]) {
    // Higher tier but shorter interval (annual Starter → monthly Growth): treat as
    // a period-end change so nobody loses prepaid annual time.
    return 'downgrade';
  }
  return 'downgrade';
}

export function quoteChange(current: CurrentPlanInput, target: TargetPlanInput, now = new Date()): ChangeQuote {
  const kind = classifyChange(current, target);
  const fraction = remainingFraction(current.periodStart, current.periodEnd, now);

  if (kind === 'same') {
    return { kind, effective: 'now', chargeMinor: 0, creditMinor: 0, remainingFraction: fraction };
  }
  if (kind === 'downgrade') {
    return { kind, effective: 'period_end', chargeMinor: 0, creditMinor: 0, remainingFraction: fraction };
  }
  if (current.trialing) {
    return { kind, effective: 'now', chargeMinor: 0, creditMinor: 0, remainingFraction: fraction };
  }

  if (current.interval === target.interval) {
    const charge = Math.max(0, Math.round((target.priceMinor - current.priceMinor) * fraction));
    return { kind, effective: 'now', chargeMinor: charge, creditMinor: 0, remainingFraction: fraction };
  }

  // Interval grows (monthly → annual): credit what's left, start a fresh period.
  const credit = Math.round(current.priceMinor * fraction);
  const charge = Math.max(0, target.priceMinor - credit);
  return {
    kind, effective: 'now', chargeMinor: charge, creditMinor: credit, remainingFraction: fraction,
    newPeriodStart: now, newPeriodEnd: addInterval(now, target.interval),
  };
}

/** Round to a whole rupee / dollar so the customer sees a clean number. */
export function roundToMajor(minor: number): number {
  return Math.round(minor / 100) * 100;
}
