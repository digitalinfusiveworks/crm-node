/**
 * One-off, idempotent data fixes for the billing fault fixes (BILLING_FAULT_FIXES). Each takes
 * `{ dryRun }` and returns log lines; run them with scripts/migrate-billing-faults.ts, on a COPY of the data first.
 *
 *   F01  migratePendingReprice     a reprice stored as pendingChange(reason 'reprice') → its own pendingReprice slot
 *   F06  backfillCouponTerms       an unused monthly coupon's type / value onto the price snapshot (from its coupon)
 *   F10  backfillBillingAnchor     billingAnchorDay from the first period start
 */
import Subscription from '../../models/Subscription';
import CouponRedemption from '../../models/CouponRedemption';
import Coupon from '../../models/Coupon';
import { migrateLegacyReprice } from './repricing';

type Opts = { dryRun?: boolean };

export async function migratePendingReprice({ dryRun }: Opts = {}): Promise<string[]> {
  const log: string[] = [];
  const rows = await Subscription.find({ 'pendingChange.reason': 'reprice' });
  for (const sub of rows) {
    log.push(`F01 ${sub._id}: reprice moved out of pendingChange`);
    if (dryRun) continue;
    migrateLegacyReprice(sub);
    await sub.save();
  }
  return log;
}

/** Terms of the coupon behind a redemption, or null if it can't be found. */
async function termsFor(redemptionId: unknown): Promise<{ type: 'percent' | 'fixed'; value: number; code: string } | null> {
  if (!redemptionId) return null;
  const r = await CouponRedemption.findById(redemptionId).select('couponId code');
  const c = r ? await Coupon.findById(r.couponId).select('type value code') : null;
  return c ? { type: c.type as 'percent' | 'fixed', value: c.value, code: c.code } : null;
}

/** Lazy F06 backfill for one subscription before its charge is worked out (older rows only had the frozen amount). Saves if it changed. */
export async function ensureCouponTerms(sub: { couponPending?: boolean; priceSnapshot?: any; couponRedemptionId?: unknown; markModified: (p: string) => void; save: () => Promise<unknown> }): Promise<void> {
  if (!sub.couponPending || !sub.priceSnapshot || sub.priceSnapshot.couponType) return;
  const t = await termsFor(sub.couponRedemptionId);
  if (!t) return;
  sub.priceSnapshot = { ...sub.priceSnapshot, couponCode: sub.priceSnapshot.couponCode || t.code, couponType: t.type, couponValue: t.value };
  sub.markModified('priceSnapshot');
  await sub.save();
}

export async function backfillCouponTerms({ dryRun }: Opts = {}): Promise<string[]> {
  const log: string[] = [];
  const rows = await Subscription.find({ couponPending: true, 'priceSnapshot.couponType': { $exists: false } });
  for (const sub of rows) {
    const t = await termsFor(sub.couponRedemptionId);
    if (!t || !sub.priceSnapshot) { log.push(`F06 ${sub._id}: coupon terms not found — left as a fixed amount, review by hand`); continue; }
    log.push(`F06 ${sub._id}: ${t.code} = ${t.type} ${t.value}`);
    if (dryRun) continue;
    sub.priceSnapshot = { ...sub.priceSnapshot, couponCode: sub.priceSnapshot.couponCode || t.code, couponType: t.type, couponValue: t.value };
    sub.markModified('priceSnapshot');
    await sub.save();
  }
  return log;
}

export async function backfillBillingAnchor({ dryRun }: Opts = {}): Promise<string[]> {
  const log: string[] = [];
  const rows = await Subscription.find({ billingAnchorDay: { $exists: false }, status: { $in: ['trialing', 'active', 'past_due', 'scheduled'] }, currentPeriodStart: { $exists: true } });
  for (const sub of rows) {
    // First period start: the trial end (the first charge date), else the first time it became active, else the period start we have.
    const firstActive = (sub.history || []).find((h) => h.to === 'active');
    const first = sub.billingType === 'prepaid' ? sub.currentPeriodStart : (sub.trialEnd || firstActive?.at || sub.currentPeriodStart);
    if (!first) continue;
    const day = new Date(first).getUTCDate();
    log.push(`F10 ${sub._id}: anchor day ${day}`);
    if (dryRun) continue;
    sub.billingAnchorDay = day;
    await sub.save();
  }
  return log;
}

export async function runBillingFaultMigrations(opts: Opts = {}): Promise<string[]> {
  return [...await migratePendingReprice(opts), ...await backfillCouponTerms(opts), ...await backfillBillingAnchor(opts)];
}

/**
 * Several live subscriptions per workspace (extra monthly purchases): the old unique index allowed ONE live row per workspace,
 * the new one allows one live MAIN plan plus any number of extras (see models/Subscription.ts). Drops the old index and builds
 * the new one. Idempotent; run once at deploy (scripts/migrate-billing-faults.ts) — startExtraMonthly also calls it lazily.
 */
let multiIndexReady: Promise<void> | null = null;
export function ensureMultiSubscriptionIndex(): Promise<void> {
  if (!multiIndexReady) {
    multiIndexReady = (async () => {
      try { await Subscription.collection.dropIndex('one_live_subscription_per_workspace'); } catch { /* already gone / never existed */ }
      await Subscription.createIndexes();
    })().catch((err) => { multiIndexReady = null; throw err; });
  }
  return multiIndexReady;
}
