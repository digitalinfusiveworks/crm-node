/**
 * Prepaid plans: 1, 2 or 3 years paid upfront, no trial, no auto-renew
 * (BILLING_V2_PLAN.md §6.2, §6.3).
 *
 *   POST /orders        quote → PaymentIntent (expected amount + currency) → gateway order
 *   POST /verify-order  signature → fetch order + payment → finalizePayment()
 *                       (captured, same order, same amount, same currency, same workspace)
 *   webhooks            order.paid / payment.captured → the same finaliser
 *
 * The Subscription row is created by the finaliser (paymentEffects.ts), so an
 * unpaid order never becomes a purchase. Buying while a paid period runs
 * books the new term to start when the current one ends (`scheduled`).
 */
import mongoose from 'mongoose';
import Subscription, { ISubscription } from '../../models/Subscription';
import PaymentIntent from '../../models/PaymentIntent';
import User from '../../models/User';
import { BillingCurrency } from '../../config/plans';
import { GatewayCode, graceDays, PREPAID_EXPIRY_NOTICE_DAYS, productName } from '../../config/payments';
import { getAdapter } from './gatewayRegistry';
import { resolveContext } from './credentials';
import { addInterval, prepaidTermStart } from './proration';
import { BillingError, loadOwner, billingCurrencyFor, gstFor, missingBuyerFields, pushHistory, notifyOwner, refreshBillingCache, audit, day } from './billingSupport';
import { quotePurchase } from './catalogService';
import { reserveCoupon, attachRedemption, releaseCoupon } from './couponService';
import { startOrder, refreshIntent } from './paymentService';
import { liveSubscription, scheduledSubscription, assertGatewayAllowed, snapshotFromQuote, assertSeatsCoverTeam } from './subscriptionCommon';
import { describeSnapshot } from './paymentEffects';
import { stopBillingQuietly } from './gatewayOps';
import { customerChange } from './repricing';

type Id = string | mongoose.Types.ObjectId;
const DAY = 86_400_000;

export interface StartPrepaidInput {
  tierCode?: string | null;
  modules: unknown;
  seats: unknown;
  termMonths: number;
  gateway: string;
  couponCode?: string | null;
  currency?: unknown;
  configurationId?: string;
}

/**
 * A renewal that leaves out tier / modules / seats keeps the plan: the change the customer scheduled if there is one
 * (a downgrade "used when you renew"), else the plan they have now (F05). Fields that are sent are never overridden. Pure.
 */
export function renewalDefaults<T extends { tierCode?: string | null; modules?: unknown; seats?: unknown }>(
  live: { billingType?: string; priceSnapshot?: any; pendingChange?: any } | null | undefined,
  input: T,
): { input: T; fromScheduledChange: boolean } {
  if (!live || live.billingType !== 'prepaid') return { input, fromScheduledChange: false };
  const scheduled = customerChange(live.pendingChange as any);
  const source = (scheduled?.snapshot || live.priceSnapshot) as { tierCode?: string; seats?: number; modules?: { key: string }[] } | null | undefined;
  if (!source) return { input, fromScheduledChange: false };
  const out = { ...input };
  let used = false;
  if ((out.modules === undefined || out.modules === null) && source.modules) { out.modules = source.modules.map((m) => m.key); used = true; }
  if ((out.seats === undefined || out.seats === null || out.seats === '') && source.seats) { out.seats = source.seats; used = true; }
  if (!out.tierCode && source.tierCode) { out.tierCode = source.tierCode; used = true; }
  return { input: out, fromScheduledChange: used && !!scheduled?.snapshot };
}

export async function startPrepaidOrder(workspaceId: Id, actor: string, rawInput: StartPrepaidInput) {
  const liveForDefaults = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  const { input, fromScheduledChange } = renewalDefaults(liveForDefaults, rawInput);
  const owner = await loadOwner(workspaceId);
  const missing = missingBuyerFields(owner);
  if (missing.length) throw new BillingError(422, 'BILLING_DETAILS_INCOMPLETE', 'Add your billing details before buying', { missing });
  const currency = billingCurrencyFor(owner, input.currency);
  const gst = gstFor(owner, currency);
  const gateway = await assertGatewayAllowed(currency, input.gateway);
  if (await scheduledSubscription(workspaceId)) {
    throw new BillingError(409, 'ALREADY_SCHEDULED', 'A plan is already booked to start when your current one ends');
  }
  const { quote, lines, tierCode, modules, seats, coupon } = await quotePurchase(workspaceId, {
    tierCode: input.tierCode, modules: input.modules, seats: input.seats, billingType: 'prepaid', termMonths: input.termMonths, couponCode: input.couponCode, currency, gst,
  });
  await assertSeatsCoverTeam(workspaceId, seats);
  const snapshot = snapshotFromQuote(quote, { configurationId: input.configurationId, coupon: coupon ? { type: coupon.type, value: coupon.value, maxDiscountMinor: coupon.maxDiscountMinor ?? null } : null });

  const live = await liveSubscription(workspaceId);
  // Same rule the finaliser applies (F04): grace days are not free, so a renewal in grace starts where the unpaid period began.
  const startsAt = prepaidTermStart(live, new Date()).start;
  const endsAt = addInterval(startsAt, 'month', quote.termMonths, startsAt.getUTCDate());

  // A monthly checkout still waiting for its mandate in ANOTHER currency is abandoned by this order:
  // only one currency can win.
  const otherMonthly = await Subscription.find({ workspaceId, isExtra: { $ne: true }, status: 'incomplete', currency: { $ne: currency } }).select('_id couponRedemptionId');
  for (const a of otherMonthly) await releaseCoupon(a.couponRedemptionId, 'replaced_other_currency');
  if (otherMonthly.length) {
    await Subscription.updateMany({ _id: { $in: otherMonthly.map((a) => a._id) }, status: 'incomplete' }, { $set: { status: 'cancelled', cancelReason: 'checkout_abandoned', endedAt: new Date() } });
  }

  // One open prepaid order at a time.
  const open = await PaymentIntent.find({ workspaceId, purpose: 'prepaid_purchase', status: { $in: ['created', 'pending'] } }).select('metadata');
  for (const o of open) await releaseCoupon(o.metadata?.couponRedemptionId, 'order_replaced');
  await PaymentIntent.updateMany({ workspaceId, purpose: 'prepaid_purchase', status: { $in: ['created', 'pending'] } }, { $set: { status: 'cancelled' } });

  const redemption = coupon && quote.discountMinor > 0
    ? await reserveCoupon({ coupon, workspaceId, billingType: 'prepaid', discountMinor: quote.discountMinor, currency })
    : null;
  try {
    const { intent, checkout } = await startOrder({
      workspaceId,
      purpose: 'prepaid_purchase',
      gateway,
      currency,
      amountMinor: quote.taxableMinor,
      taxMinor: quote.taxMinor,
      description: `${productName()} ${describeSnapshot(snapshot)} — ${quote.termMonths} months prepaid`,
      metadata: { snapshot, termMonths: quote.termMonths, tierCode, modules, seats, configurationId: input.configurationId, couponRedemptionId: redemption?._id ? String(redemption._id) : undefined },
    });
    await attachRedemption(redemption?._id, { paymentIntentId: intent._id });
    // The currency locks when the purchase is paid (refreshBillingCache), not on an abandoned order.
    await audit({ workspaceId, actor, action: 'prepaid.order_started', targetType: 'PaymentIntent', targetId: String(intent._id), after: { tierCode, modules, seats, termMonths: quote.termMonths, gateway, totalMinor: quote.totalMinor, configurationId: input.configurationId } });
    return {
      intentId: String(intent._id),
      billingType: 'prepaid' as const,
      quote,
      lines,
      startsAt,
      endsAt,
      startsLater: startsAt.getTime() > Date.now() + 60_000,
      // A renewal in grace starts where the unpaid period began (F04), so the term the customer pays for is shorter than it looks.
      startsInPast: startsAt.getTime() < Date.now() - 60_000,
      // The plan was filled in from the scheduled change (F05) — checkout says so.
      includesScheduledChange: fromScheduledChange,
      checkoutSession: checkout,
    };
  } catch (err) {
    await releaseCoupon(redemption?._id, 'checkout_failed');
    throw err;
  }
}

/**
 * Browser callback after paying an order (prepaid, add-on proration, pay-now).
 * Signature first, then the truth from the gateway; the finaliser checks the
 * amount, currency, order and workspace and refuses anything that differs.
 */
export async function verifyOrder(workspaceId: Id, payload: Record<string, any>) {
  const gateway = String(payload.gateway || '') as GatewayCode;
  if (!['razorpay', 'cashfree', 'paypal'].includes(gateway)) throw new BillingError(400, 'GATEWAY_REQUIRED', 'gateway is required');
  const verdict = await getAdapter(gateway).verifyCheckoutCallback(resolveContext(gateway), payload);
  if (!verdict.ok) throw new BillingError(400, 'SIGNATURE_INVALID', 'Payment confirmation could not be verified');
  const ref = verdict.reference;
  let intent = ref ? await PaymentIntent.findOne({ workspaceId, gateway, gatewayOrderId: ref }) : null;
  if (!intent && payload.intent && mongoose.Types.ObjectId.isValid(payload.intent)) intent = await PaymentIntent.findOne({ _id: payload.intent, workspaceId, gateway });
  if (!intent) throw new BillingError(404, 'NOT_FOUND', 'No matching order found');
  // The signed order must be THIS intent's order.
  if (ref && intent.gatewayOrderId && ref !== intent.gatewayOrderId) throw new BillingError(400, 'ORDER_MISMATCH', 'Payment confirmation is for a different order');
  const fresh = await refreshIntent(intent);
  const sub = (fresh.purpose === 'prepaid_purchase' || fresh.purpose === 'renewal_bundle') && fresh.appliedAt ? await Subscription.findOne({ paymentIntentId: fresh._id }) : null;
  return {
    kind: 'order' as const,
    intentId: String(fresh._id),
    purpose: fresh.purpose,
    status: fresh.status,          // succeeded | pending | failed | needs_review
    subscriptionId: sub ? String(sub._id) : fresh.subscriptionId ? String(fresh.subscriptionId) : undefined,
    subscriptionStatus: sub?.status,
    startsAt: sub?.currentPeriodStart,
    endsAt: sub?.currentPeriodEnd,
  };
}

// ─── jobs ──────────────────────────────────────────────────────────────────

async function each<T>(items: T[], fn: (t: T) => Promise<void>, label: string): Promise<number> {
  let n = 0;
  for (const it of items) {
    try { await fn(it); n++; } catch (err) { console.error(`[billingJobs] ${label} failed`, err); }
  }
  return n;
}

/**
 * Scheduled purchases whose start has come: the current plan ends, the
 * scheduled one goes live. A monthly plan booked after a prepaid term is
 * charged for its first month straight away (no trial).
 */
export async function runActivateScheduled(now = new Date()): Promise<number> {
  const due = await Subscription.find({ status: 'scheduled', currentPeriodStart: { $lte: now } }).limit(200);
  return each(due, async (next) => {
    const live = await Subscription.findOne({ workspaceId: next.workspaceId, isExtra: { $ne: true }, status: { $in: ['incomplete', 'trialing', 'active', 'past_due'] } });
    if (live) {
      const stopped = { gateway: live.gateway, gatewaySubscriptionId: live.gatewaySubscriptionId, mandate: live.mandate ? { ...((live.mandate as any).toObject?.() ?? live.mandate) } : null };
      pushHistory(live, 'cancelled', 'superseded_by_scheduled', 'system');
      live.endedAt = now;
      live.nextChargeAt = undefined;
      await live.save();
      // A monthly plan that is now replaced must not charge again.
      if (live.billingType !== 'prepaid') await stopBillingQuietly(stopped as any, 'superseded by scheduled plan');
    }
    if (next.billingType === 'recurring' && next.mandate?.status !== 'active') {
      pushHistory(next, 'cancelled', 'mandate_not_authorised', 'system');
      next.endedAt = now;
      await next.save();
      await releaseCoupon(next.couponRedemptionId, 'mandate_not_authorised');
      await notifyOwner(next.workspaceId, 'autopay-required', 'Your monthly plan could not start',
        'Auto-pay was never authorised for the monthly plan that was due to start today, so it didn’t start. Choose a plan from the Billing page — your data is safe.', '/dashboard/billing?action=choose-plan');
      await refreshBillingCache(next.workspaceId);
      return;
    }
    pushHistory(next, 'active', 'scheduled_started', 'system');
    if (next.billingType === 'recurring') {
      next.currentPeriodStart = now;
      next.billingAnchorDay = now.getUTCDate(); // a new billing cycle starts today (F10)
      next.currentPeriodEnd = addInterval(now, 'month', 1, next.billingAnchorDay);
      next.nextChargeAt = now;
    }
    await next.save();
    await notifyOwner(next.workspaceId, 'plan-changed', 'Your new plan has started',
      `Your ${next.priceSnapshot ? describeSnapshot(next.priceSnapshot) : next.planCode} is now active${next.billingType === 'prepaid' ? ` until ${day(next.currentPeriodEnd)}` : ''}.`);
    await refreshBillingCache(next.workspaceId);
  }, 'activateScheduled');
}

/** Prepaid terms: reminders 30 / 7 / 1 days before the end, then the 7-day grace when it ends unrenewed. */
export async function runPrepaidExpiry(now = new Date()): Promise<number> {
  let n = 0;
  const soon = new Date(now.getTime() + Math.max(...PREPAID_EXPIRY_NOTICE_DAYS) * DAY);
  const ending = await Subscription.find({ billingType: 'prepaid', status: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: { $lte: soon, $gt: now } }).limit(1000);
  n += await each(ending, async (sub) => {
    const daysLeft = Math.ceil((sub.currentPeriodEnd!.getTime() - now.getTime()) / DAY);
    const notice = PREPAID_EXPIRY_NOTICE_DAYS.filter((d) => daysLeft <= d && !(sub.expiryNoticesSent || []).includes(d)).sort((a, b) => a - b)[0];
    if (notice === undefined) return;
    if (await Subscription.exists({ workspaceId: sub.workspaceId, status: 'scheduled' })) return; // already renewed
    await notifyOwner(sub.workspaceId, 'renewal-reminder', 'Your prepaid plan ends soon',
      `Your prepaid plan ends on ${day(sub.currentPeriodEnd)}. Renew from the Billing page to keep everything running — after a ${graceDays()}-day grace period only Free features stay open (your data is kept).`,
      '/dashboard/billing?action=renew');
    sub.expiryNoticesSent = [...new Set([...(sub.expiryNoticesSent || []), ...PREPAID_EXPIRY_NOTICE_DAYS.filter((d) => daysLeft <= d)])];
    await sub.save();
  }, 'prepaidReminders');

  const ended = await Subscription.find({ billingType: 'prepaid', status: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: { $lte: now } }).limit(500);
  n += await each(ended, async (sub) => {
    if (await Subscription.exists({ workspaceId: sub.workspaceId, status: 'scheduled' })) return; // the renewal takes over (activateScheduled)
    pushHistory(sub, 'past_due', 'prepaid_term_ended', 'system');
    sub.pastDueSince = sub.currentPeriodEnd;
    sub.graceEndsAt = new Date(sub.currentPeriodEnd!.getTime() + graceDays() * DAY);
    sub.remindersSent = [];
    await sub.save();
    await notifyOwner(sub.workspaceId, 'payment-reminder', 'Your prepaid plan has ended',
      `Your prepaid plan ended on ${day(sub.currentPeriodEnd)}. Renew by ${day(sub.graceEndsAt)} to keep full access — after that only Free features stay open. Your data is safe.`,
      '/dashboard/billing?action=renew');
    await refreshBillingCache(sub.workspaceId);
  }, 'prepaidEnded');
  // A renewal booked for today takes over straight away.
  n += await runActivateScheduled(now);
  return n;
}

export type { ISubscription, BillingCurrency };
