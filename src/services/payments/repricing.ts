/**
 * Price changes the platform makes ("move to current prices") are kept apart
 * from changes the customer makes (BILLING_FAULT_FIXES F01 / F02):
 *
 *   pendingChange   what the CUSTOMER asked for (a downgrade, fewer modules) — they can cancel it.
 *   pendingReprice  new UNIT PRICES from a SuperAdmin reprice — only a SuperAdmin or the charge that
 *                   applies it can remove it. It is applied ON TOP of whichever plan is next charged.
 *
 * Pure functions, no DB — unit-tested in tests/billingFaults.test.ts.
 */
import type { IPriceSnapshot } from '../../models/Subscription';
import { taxFor, snapshotGst, couponDiscount, CouponTerms } from './pricing';
import { seatsMonthlyOf } from './seatBlocks';

const DAY = 86_400_000;

export interface PendingReprice {
  /** New per-seat monthly price (only when the plan has a seat block). */
  seatPriceMinor?: number;
  seatVersion?: number;
  tierPrices: { code: string; monthlyMinor: number; version?: number }[];
  modulePrices: { key: string; monthlyMinor: number; version?: number }[];
  effectiveAt: Date;
  actor?: string;
}

export interface PendingChangeLike {
  planCode?: string;
  reason?: string;
  snapshot?: IPriceSnapshot | null;
  effectiveAt: Date;
}

/** The unit prices of `target` as a reprice notice (the prices the owner is told about are the prices charged). */
export function repriceFromSnapshot(target: IPriceSnapshot, effectiveAt: Date, actor?: string): PendingReprice {
  return {
    ...(target.seats && target.seatPriceMinor !== undefined ? { seatPriceMinor: target.seatPriceMinor, seatVersion: target.seatVersion } : {}),
    tierPrices: [{ code: target.tierCode, monthlyMinor: target.tierMonthlyMinor, version: target.tierVersion }],
    modulePrices: target.modules.map((m) => ({ key: m.key, monthlyMinor: m.monthlyMinor, version: m.version })),
    effectiveAt,
    actor,
  };
}

/**
 * Replace the unit prices of the items in `snap` that the reprice lists, then recalculate the monthly
 * subtotal and tax. Items the reprice doesn't list keep their price; seat COUNT, tier and modules never change.
 */
export function applyReprice(snap: IPriceSnapshot, reprice: PendingReprice): IPriceSnapshot {
  const seatPriceMinor = snap.seats && reprice.seatPriceMinor !== undefined ? reprice.seatPriceMinor : snap.seatPriceMinor;
  const seatVersion = snap.seats && reprice.seatPriceMinor !== undefined ? (reprice.seatVersion ?? snap.seatVersion) : snap.seatVersion;
  const tier = reprice.tierPrices.find((t) => t.code === snap.tierCode);
  const tierMonthlyMinor = tier ? tier.monthlyMinor : snap.tierMonthlyMinor;
  const tierVersion = tier ? (tier.version ?? snap.tierVersion) : snap.tierVersion;
  const modules = snap.modules.map((m) => {
    const p = reprice.modulePrices.find((x) => x.key === m.key);
    return p ? { ...m, monthlyMinor: p.monthlyMinor, version: p.version ?? m.version } : m;
  });
  // A platform reprice moves EVERY seat block to the new unit price, so the blocks collapse to one.
  const repricedSeats = !!(snap.seats && reprice.seatPriceMinor !== undefined);
  const seatsMonthly = repricedSeats || !snap.seatBlocks?.length ? (snap.seats && seatPriceMinor !== undefined ? snap.seats * seatPriceMinor : 0) : seatsMonthlyOf(snap);
  const monthlyMinor = seatsMonthly + tierMonthlyMinor + modules.reduce((s, m) => s + m.monthlyMinor, 0);
  const next: IPriceSnapshot = {
    ...snap,
    ...(snap.seats ? { seatPriceMinor, seatVersion } : {}),
    tierMonthlyMinor, tierVersion, modules, monthlyMinor,
    grossMinor: monthlyMinor * (snap.termMonths || 1),
    ...taxFor(monthlyMinor, snapshotGst(snap)),
  };
  if (repricedSeats) delete next.seatBlocks;
  // The "was ₹X" list price is no longer true after a reprice.
  delete next.listMonthlyMinor;
  // A coupon with terms follows the new price (F06); a legacy fixed amount stays capped to it.
  next.discountMinor = pendingCouponDiscount(next);
  return next;
}

/** The coupon a snapshot carries, if it has terms (older snapshots only have the frozen `discountMinor`). */
export function couponTermsOf(snap: Pick<IPriceSnapshot, 'couponCode' | 'couponType' | 'couponValue' | 'couponMaxDiscountMinor'> | null | undefined): CouponTerms | null {
  if (!snap?.couponType || !(Number(snap.couponValue) > 0)) return null;
  return { code: snap.couponCode || '', type: snap.couponType, value: Number(snap.couponValue), maxDiscountMinor: snap.couponMaxDiscountMinor ?? null };
}

/**
 * The discount a not-yet-used MONTHLY coupon takes off a charge of `snap.monthlyMinor`, worked out NOW from
 * the coupon's terms — so a 50% coupon taken on a big plan is 50% of whatever plan is charged, not a frozen amount.
 * A snapshot with no coupon terms (taken before terms were stored) keeps its stored amount, never above the charge.
 */
export function pendingCouponDiscount(snap: IPriceSnapshot): number {
  const terms = couponTermsOf(snap);
  if (terms) return couponDiscount(snap.monthlyMinor, terms);
  return Math.max(0, Math.min(snap.monthlyMinor, Math.round(Number(snap.discountMinor) || 0)));
}

/** Carry an unused monthly coupon (code, type, value) from one snapshot to another and recalculate its amount. */
export function carryCoupon(from: IPriceSnapshot, to: IPriceSnapshot): IPriceSnapshot {
  const next: IPriceSnapshot = { ...to, couponCode: from.couponCode };
  if (from.couponType) { next.couponType = from.couponType; next.couponValue = from.couponValue; if (from.couponMaxDiscountMinor) next.couponMaxDiscountMinor = from.couponMaxDiscountMinor; }
  next.discountMinor = from.couponType ? pendingCouponDiscount(next) : Math.min(to.monthlyMinor, from.discountMinor || 0);
  return next;
}

/**
 * Split what is stored in `pendingChange` / `pendingReprice`. Rows written before the reprice slot existed hold
 * a reprice inside `pendingChange` (reason 'reprice'); it is read as a reprice here so it is never treated as the
 * customer's own change (and can't be cancelled by them).
 */
export function splitPending(pendingChange: PendingChangeLike | null | undefined, pendingReprice: PendingReprice | null | undefined): { change: PendingChangeLike | null; reprice: PendingReprice | null } {
  if (pendingChange?.reason === 'reprice') {
    const legacy = pendingChange.snapshot ? repriceFromSnapshot(pendingChange.snapshot, pendingChange.effectiveAt, 'legacy') : null;
    return { change: null, reprice: pendingReprice || legacy };
  }
  return { change: pendingChange || null, reprice: pendingReprice || null };
}

/** The customer's own scheduled change, or null (a platform reprice is not one). */
export function customerChange<T extends PendingChangeLike>(pendingChange: T | null | undefined): T | null {
  return pendingChange && pendingChange.reason !== 'reprice' ? pendingChange : null;
}

export interface Composed {
  snapshot: IPriceSnapshot;
  changeApplied: boolean;
  repriceApplied: boolean;
}

/**
 * The plan and prices the charge due at `due` is for: the customer's pending snapshot if it is due (else the
 * current one), then the reprice if it is due. One function for the charge, the mandate ceiling, the pre-debit
 * notice and the subscription summary, so they can never disagree. Pass a far-future `due` for "everything pending".
 */
export function composeNext(input: {
  current: IPriceSnapshot;
  change?: PendingChangeLike | null;
  reprice?: PendingReprice | null;
  due: Date;
}): Composed {
  const dueMs = input.due.getTime();
  const changeApplied = !!(input.change?.snapshot && input.change.effectiveAt.getTime() <= dueMs + DAY);
  let snapshot = changeApplied ? (input.change!.snapshot as IPriceSnapshot) : input.current;
  const repriceApplied = !!(input.reprice && input.reprice.effectiveAt.getTime() <= dueMs + DAY);
  if (repriceApplied) snapshot = applyReprice(snapshot, input.reprice!);
  return { snapshot, changeApplied, repriceApplied };
}

/**
 * Move a reprice stored the old way (inside `pendingChange`, reason 'reprice') into its own slot. Works on a
 * Subscription document or a plain object; returns true if it changed anything. Used lazily by every customer
 * action and by scripts/migrate-pending-reprice.ts for the stored rows (F01 step 6).
 */
export function migrateLegacyReprice(sub: { pendingChange?: any; pendingReprice?: any }): boolean {
  if (sub.pendingChange?.reason !== 'reprice') return false;
  const { reprice } = splitPending(sub.pendingChange, sub.pendingReprice);
  sub.pendingReprice = reprice;
  sub.pendingChange = null;
  return true;
}
