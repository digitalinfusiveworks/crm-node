/**
 * Coupons (COUPONS_PLAN.md rev 2): prepaid / monthly / both, ONCE per
 * workspace, percent or fixed off the total before GST. On monthly the
 * discount is used on one charge — the first paid month.
 *
 *   checkout  → reserveCoupon()  takes one use ATOMICALLY (heldCount) — the cap is
 *                                enforced here, before any money moves
 *   captured  → redeemCoupon()   held → redeemed, inside the finalizePayment transaction
 *   abandoned → releaseCoupon()  the use goes back (and the workspace may try again)
 *
 * Pure rules (validation, labels, guess guard) live in couponRules.ts.
 */
import mongoose, { ClientSession } from 'mongoose';
import Coupon, { ICoupon } from '../../models/Coupon';
import CouponRedemption, { ICouponRedemption } from '../../models/CouponRedemption';
import { BillingCurrency, BillingType } from '../../config/plans';
import { BillingError } from './billingSupport';
import { normaliseCode, CouponGuessGuard, couponAllowsTerm, describeTerms } from './couponRules';

export { normaliseCode } from './couponRules';

type Id = string | mongoose.Types.ObjectId;

const guessGuard = new CouponGuessGuard();

/** A coupon can still take a new use: not over its cap counting held uses. */
const HAS_ROOM = {
  $or: [
    { maxRedemptions: null },
    { maxRedemptions: { $exists: false } },
    { $expr: { $lt: [{ $add: ['$redemptionCount', { $ifNull: ['$heldCount', 0] }] }, '$maxRedemptions'] } },
  ],
};

/** Is this coupon usable by this workspace for this purchase? Throws a BillingError explaining why not. */
export async function findUsableCoupon(code: string, ctx: { workspaceId: Id | null; billingType: BillingType; currency: BillingCurrency; guardKey?: string; termMonths?: number }, now = new Date()): Promise<ICoupon> {
  // Guessing guard per workspace; anonymous callers (the public pricing calculator) per IP via ctx.guardKey.
  const guardKey = ctx.workspaceId ? String(ctx.workspaceId) : (ctx.guardKey || 'anonymous');
  const wait = guessGuard.retryAfter(guardKey, now.getTime());
  if (wait) throw new BillingError(429, 'COUPON_RATE_LIMITED', `Too many invalid coupon codes. Try again in ${Math.ceil(wait / 60)} minute${wait > 60 ? 's' : ''}.`, { retryAfterSeconds: wait });

  const c = await Coupon.findOne({ code: normaliseCode(code) });
  if (!c) {
    guessGuard.miss(guardKey, now.getTime());
    throw new BillingError(422, 'COUPON_NOT_FOUND', 'This coupon code is not valid');
  }
  if (!c.isActive) throw new BillingError(422, 'COUPON_INACTIVE', 'This coupon is no longer active');
  if (c.validFrom && c.validFrom.getTime() > now.getTime()) throw new BillingError(422, 'COUPON_NOT_STARTED', 'This coupon is not valid yet');
  if (c.validUntil && c.validUntil.getTime() < now.getTime()) throw new BillingError(422, 'COUPON_EXPIRED', 'This coupon has expired');
  const scope = ctx.billingType === 'prepaid' ? 'prepaid' : 'monthly';
  if (c.appliesTo !== 'both' && c.appliesTo !== scope) {
    throw new BillingError(422, 'COUPON_NOT_FOR_BILLING_TYPE', `This coupon is only for ${c.appliesTo === 'prepaid' ? 'prepaid' : 'monthly'} plans`);
  }
  // F13: a coupon limited to some terms is refused on the others (a percent coupon must not run for 36 months by accident).
  const term = ctx.termMonths ?? (ctx.billingType === 'prepaid' ? undefined : 1);
  if (term && !couponAllowsTerm(c.allowedTerms, term)) {
    throw new BillingError(422, 'COUPON_NOT_FOR_TERM', `This coupon is only for ${describeTerms(c.allowedTerms)}`);
  }
  if (c.type === 'fixed' && c.currency && c.currency !== ctx.currency) {
    throw new BillingError(422, 'COUPON_CURRENCY', `This coupon is for ${c.currency} payments`);
  }
  if (ctx.workspaceId) {
    const used = await CouponRedemption.exists({ couponId: c._id, workspaceId: ctx.workspaceId, status: 'redeemed' });
    if (used) throw new BillingError(422, 'COUPON_ALREADY_USED', 'Your workspace has already used this coupon');
  }
  if (c.maxRedemptions) {
    // A use this workspace already holds (a retry of its own checkout) doesn't count against it.
    const ownHold = ctx.workspaceId ? await CouponRedemption.exists({ couponId: c._id, workspaceId: ctx.workspaceId, status: 'reserved' }) : null;
    const taken = c.redemptionCount + (c.heldCount || 0) - (ownHold ? 1 : 0);
    if (taken >= c.maxRedemptions) throw new BillingError(422, 'COUPON_EXHAUSTED', 'This coupon has been fully used');
  }
  return c;
}

/**
 * Hold the coupon for this checkout. Re-uses this workspace's earlier unredeemed
 * reservation (a retry / abandoned checkout) without taking a second use.
 */
export async function reserveCoupon(input: {
  coupon: ICoupon; workspaceId: Id; billingType: BillingType; discountMinor: number; currency: string;
  paymentIntentId?: Id; subscriptionId?: Id;
}): Promise<ICouponRedemption> {
  const set = {
    code: input.coupon.code,
    billingType: input.billingType,
    discountMinor: input.discountMinor,
    currency: input.currency,
  };
  const held = await CouponRedemption.findOne({ couponId: input.coupon._id, workspaceId: input.workspaceId, status: 'reserved' });
  if (held) {
    // Still held by another live purchase (a monthly plan waiting for its first charge, an open order)? Then it's in use.
    const [Subscription, PaymentIntent] = await Promise.all([
      import('../../models/Subscription').then((m) => m.default),
      import('../../models/PaymentIntent').then((m) => m.default),
    ]);
    const bySub = held.subscriptionId && String(held.subscriptionId) !== String(input.subscriptionId || '')
      ? await Subscription.exists({ _id: held.subscriptionId, couponPending: true, status: { $in: ['incomplete', 'trialing', 'active', 'past_due', 'scheduled'] } })
      : null;
    const byIntent = held.paymentIntentId && String(held.paymentIntentId) !== String(input.paymentIntentId || '')
      ? await PaymentIntent.exists({ _id: held.paymentIntentId, status: { $in: ['created', 'pending'] } })
      : null;
    if (bySub || byIntent) throw new BillingError(422, 'COUPON_IN_USE', 'This coupon is already being used on another checkout for your workspace');
    // Take the stale reservation over for this checkout — it already holds a use, so nothing is counted again.
    const update: Record<string, any> = { $set: { ...set }, $unset: {} as Record<string, 1> };
    if (input.subscriptionId) update.$set.subscriptionId = input.subscriptionId; else update.$unset.subscriptionId = 1;
    if (input.paymentIntentId) update.$set.paymentIntentId = input.paymentIntentId; else update.$unset.paymentIntentId = 1;
    const taken = await CouponRedemption.findOneAndUpdate({ _id: held._id, status: 'reserved' }, update, { returnDocument: 'after' });
    if (taken) return taken;
  }

  // Take one use atomically. Losing this race is the ONLY way to be refused for the cap.
  const hold = await Coupon.updateOne({ _id: input.coupon._id, ...HAS_ROOM }, { $inc: { heldCount: 1 } });
  if (hold.modifiedCount !== 1) throw new BillingError(422, 'COUPON_EXHAUSTED', 'This coupon has been fully used');
  try {
    return await CouponRedemption.create({
      couponId: input.coupon._id, workspaceId: input.workspaceId, status: 'reserved', ...set,
      ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}),
      ...(input.paymentIntentId ? { paymentIntentId: input.paymentIntentId } : {}),
    });
  } catch (err) {
    await Coupon.updateOne({ _id: input.coupon._id, heldCount: { $gt: 0 } }, { $inc: { heldCount: -1 } });
    if ((err as { code?: number }).code === 11000) throw new BillingError(422, 'COUPON_ALREADY_USED', 'Your workspace has already used this coupon');
    throw err;
  }
}

export async function attachRedemption(redemptionId: Id | undefined, link: { paymentIntentId?: Id; subscriptionId?: Id }): Promise<void> {
  if (!redemptionId) return;
  await CouponRedemption.updateOne({ _id: redemptionId, status: 'reserved' }, { $set: link });
}

/** Mark the coupon used. Runs inside the finalizePayment transaction. Idempotent. */
export async function redeemCoupon(redemptionId: Id | undefined, link: { billingPaymentId?: Id; discountMinor?: number }, session?: ClientSession): Promise<boolean> {
  if (!redemptionId) return false;
  const set: Record<string, unknown> = { status: 'redeemed', redeemedAt: new Date() };
  if (link.billingPaymentId) set.billingPaymentId = link.billingPaymentId;
  if (link.discountMinor !== undefined) set.discountMinor = link.discountMinor;
  const r = await CouponRedemption.findOneAndUpdate({ _id: redemptionId, status: 'reserved' }, { $set: set }, { returnDocument: 'after', session });
  if (!r) return false;
  // The use was held at reserve time: move it from held to redeemed.
  const moved = await Coupon.updateOne({ _id: r.couponId, heldCount: { $gt: 0 } }, { $inc: { heldCount: -1, redemptionCount: 1 } }, { session });
  if (moved.modifiedCount === 1) return true;
  // A reservation made before heldCount existed: fall back to the capped increment.
  const inc = await Coupon.updateOne({ _id: r.couponId, ...HAS_ROOM }, { $inc: { redemptionCount: 1 } }, { session });
  return inc.modifiedCount === 1;
}


export async function hasOpenOrder(
  redemption: { paymentIntentId?: Id | null },
  lookup: (intentId: Id) => Promise<boolean> = async (intentId) => {
    const PaymentIntent = (await import('../../models/PaymentIntent')).default;
    return !!(await PaymentIntent.exists({ _id: intentId, status: { $in: ['created', 'pending'] } }));
  },
): Promise<boolean> {
  if (!redemption.paymentIntentId) return false;
  return lookup(redemption.paymentIntentId);
}

/** Give a held use back. Returns true when something was released. */
export async function releaseCoupon(redemptionId: Id | undefined, reason = 'checkout_abandoned'): Promise<boolean> {
  if (!redemptionId) return false;
  const r = await CouponRedemption.findOneAndUpdate(
    { _id: redemptionId, status: 'reserved' },
    { $set: { status: 'released', releasedAt: new Date(), releaseReason: reason } },
    { returnDocument: 'after' }
  );
  if (!r) return false;
  await Coupon.updateOne({ _id: r.couponId, heldCount: { $gt: 0 } }, { $inc: { heldCount: -1 } });
  return true;
}

/** Reservations whose checkout was abandoned (> 48 h, nothing paid, no plan waiting on them) go back. */
export async function releaseStaleReservations(now = new Date()): Promise<number> {
  const stale = await CouponRedemption.find({
    status: 'reserved', updatedAt: { $lte: new Date(now.getTime() - 48 * 3_600_000) }, subscriptionId: { $exists: false },
  }).select('_id paymentIntentId').limit(500).lean();
  if (!stale.length) return 0;
  const PaymentIntent = (await import('../../models/PaymentIntent')).default;
  let n = 0;
  for (const r of stale) {
    // An order still open at the gateway keeps its hold (the customer may be paying right now).
    if (r.paymentIntentId && await PaymentIntent.exists({ _id: r.paymentIntentId, status: { $in: ['created', 'pending'] } })) continue;
    if (await releaseCoupon(r._id, 'stale')) n += 1;
  }
  return n;
}

/** Recompute held / redeemed counters from the redemption rows (SuperAdmin repair; also backfills heldCount). */
export async function recountCoupon(couponId: Id): Promise<{ heldCount: number; redemptionCount: number }> {
  const id = new mongoose.Types.ObjectId(String(couponId));
  const rows = await CouponRedemption.aggregate([{ $match: { couponId: id } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r.n]));
  const counts = { heldCount: by.reserved || 0, redemptionCount: by.redeemed || 0 };
  await Coupon.updateOne({ _id: id }, { $set: counts });
  return counts;
}

/** Any reservation or use at all → the coupon's terms are frozen (A2). */
export async function couponInUse(couponId: Id): Promise<boolean> {
  return !!(await CouponRedemption.exists({ couponId, status: { $in: ['reserved', 'redeemed'] } }));
}
