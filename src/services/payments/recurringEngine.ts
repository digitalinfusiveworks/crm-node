/**
 * Our own monthly billing engine (BILLING_V2_PLAN.md §6.1). The gateway only
 * holds a mandate (Razorpay recurring token / Cashfree on-demand); WE decide
 * when and how much to charge.
 *
 *   POST /subscriptions        quote → Subscription (incomplete) → createMandate
 *   POST /verify-subscription  signature → fetchMandate → trialing (or active, charged now)
 *   chargeScheduler (15 min)   pre-debit notice ≥ 24 h ahead → charge exactly what's owed
 *   charge captured            finalizePayment() → period advanced, invoice, next charge date
 *   charge failed              past_due + 7-day grace, retries on day 1 / 3 / 5
 *
 * The amount can never exceed the mandate's maximum: if a change would, the
 * owner is asked to re-authorise before the charge date.
 *
 * PayPal (USD) has no merchant-initiated recurring, so its monthly plans stay
 * on PayPal's own subscription (engine 'gateway', subscriptionService.ts).
 */
import mongoose from 'mongoose';
import { randomUUID as uuid } from 'crypto';
import Subscription, { ISubscription, IPriceSnapshot } from '../../models/Subscription';
import PaymentIntent, { IPaymentIntent } from '../../models/PaymentIntent';
import User from '../../models/User';
import { BillingCurrency, PlanLimitsDoc, BASE_TIER } from '../../config/plans';
import {
  GatewayCode, appUrl, paymentsMode, graceDays, CHARGE_RETRY_DAYS, PRE_DEBIT_NOTICE_HOURS, chargeLeadMs,
  mandateAutoDebitLimitMinor, productName,
} from '../../config/payments';
import { getAdapter } from './gatewayRegistry';
import { resolveContext } from './credentials';
import { GatewayEvent, NormalizedMandate, NormalizedPayment, GatewayError } from './types';
import { monthlyChargeFor, Amounts, taxFor, MIN_CHARGE_MINOR, snapshotGst } from './pricing';
import { addInterval } from './proration';
import { composeNext, splitPending, carryCoupon, pendingCouponDiscount } from './repricing';
import { ensureCouponTerms } from './faultMigrations';
import {
  BillingError, loadOwner, customerInfo, billingCurrencyFor, gstFor, missingBuyerFields, pushHistory, notifyOwner,
  refreshBillingCache, audit, money, day,
} from './billingSupport';
import { quotePurchase, isTrialEligible } from './catalogService';
import { reserveCoupon, releaseCoupon, redeemCoupon } from './couponService';
import {
  liveSubscription, scheduledSubscription, assertGatewayAllowed, snapshotFromQuote, mandateMaxFor, periodForNextCharge,
  legacySnapshot, monthlyOf, subGst, assertSeatsCoverTeam,
} from './subscriptionCommon';
import { describeSnapshot } from './paymentEffects';
import { confirmIntent, startOrder, refreshIntent } from './paymentService';
import { revokeMandateQuietly, cancelGatewaySubscriptionQuietly } from './gatewayOps';
import { getPlans } from '../entitlementService';

type Id = string | mongoose.Types.ObjectId;
const DAY = 86_400_000;
const HOUR = 3_600_000;

function trialMs(trialDays: number): number {
  const minutes = Number(process.env.BILLING_TRIAL_MINUTES);
  if (paymentsMode() === 'test' && Number.isFinite(minutes) && minutes > 0) return minutes * 60_000;
  return trialDays * DAY;
}

function mandateNote(currency: BillingCurrency, monthlyTotalMinor: number, method?: string): string | null {
  if (currency !== 'INR' || method === 'emandate' || method === 'enach') return null;
  return monthlyTotalMinor > mandateAutoDebitLimitMinor()
    ? `Card and UPI auto-debits above ${money(mandateAutoDebitLimitMinor(), 'INR')} need your approval each month. Choose a bank mandate (eNACH) to keep renewals automatic.`
    : null;
}

// ─── checkout: set up the mandate ──────────────────────────────────────────

export interface StartMonthlyInput {
  /** Usage tier; omitted = Base. */
  tierCode?: string | null;
  modules: unknown;
  seats: unknown;
  gateway: string;
  couponCode?: string | null;
  mandateMethod?: string;
  /** Chosen currency (default INR); must match once the workspace's currency is locked. */
  currency?: unknown;
  /** The calculator configuration this checkout came from (recorded on the snapshot). */
  configurationId?: string;
}

export async function startMonthly(workspaceId: Id, actor: string, input: StartMonthlyInput) {
  const owner = await loadOwner(workspaceId);
  const missing = missingBuyerFields(owner);
  if (missing.length) throw new BillingError(422, 'BILLING_DETAILS_INCOMPLETE', 'Add your billing details before subscribing', { missing });
  const currency = billingCurrencyFor(owner, input.currency);
  const gst = gstFor(owner, currency);
  const gateway = await assertGatewayAllowed(currency, input.gateway);
  const adapter = getAdapter(gateway);

  const { quote, lines, tierCode, modules, seats, coupon, plan } = await quotePurchase(workspaceId, {
    tierCode: input.tierCode, modules: input.modules, seats: input.seats, billingType: 'recurring', couponCode: input.couponCode, currency, gst,
  });
  await assertSeatsCoverTeam(workspaceId, seats);

  const booked = await scheduledSubscription(workspaceId);
  if (booked) {
    // A monthly plan booked over a free trial whose auto-pay was never authorised is an abandoned checkout: replace it.
    const abandoned = booked.billingType === 'recurring' && booked.mandate?.status !== 'active' && (booked.history || []).some((h) => h.reason === 'monthly_after_trial');
    if (!abandoned) throw new BillingError(409, 'ALREADY_SCHEDULED', 'A plan is already booked to start when your current one ends');
    pushHistory(booked, 'cancelled', 'checkout_abandoned', actor);
    booked.endedAt = new Date();
    await booked.save();
    await releaseCoupon(booked.couponRedemptionId, 'checkout_abandoned');
  }
  const live = await liveSubscription(workspaceId);
  // Prepaid → monthly: the mandate is set up now, its first charge is when the prepaid term ends (no trial).
  const afterPrepaid = !!live && live.billingType === 'prepaid' && live.status === 'active' && !!live.currentPeriodEnd;
  // Buying a plan during a card-less free trial: the trial ends the moment the new plan's auto-pay is authorised,
  // so the new plan is booked to start NOW (status 'scheduled'; activated as soon as the mandate is active) and the
  // trial keeps running if the customer abandons the checkout.
  const overTrial = !!live && live.status === 'trialing' && !!live.cardlessTrial;
  if (live && !afterPrepaid && !overTrial) throw new BillingError(409, 'ALREADY_SUBSCRIBED', 'This workspace already has a plan. Use change plan instead.');

  if (!adapter.capabilities.merchantInitiatedRecurring) {
    if (afterPrepaid) throw new BillingError(422, 'GATEWAY_NOT_AVAILABLE', 'Monthly plans after a prepaid term need Razorpay or Cashfree');
    if (overTrial) throw new BillingError(422, 'GATEWAY_NOT_AVAILABLE', 'To buy a monthly plan during your free trial, pay with Razorpay or Cashfree — or choose a prepaid plan');
    if (coupon && quote.discountMinor > 0) throw new BillingError(422, 'COUPON_NOT_SUPPORTED', 'Coupons on monthly plans are not available with PayPal yet — choose prepaid, or another payment method');
    const { startGatewayMonthly } = await import('./subscriptionService');
    return startGatewayMonthly(workspaceId, actor, { owner, gateway, quote, tierCode, modules, plan, configurationId: input.configurationId });
  }

  // An open prepaid order in ANOTHER currency is abandoned by this checkout: only one currency can win
  // (a payment that still lands on it goes to review — see paymentService).
  const otherOrders = await PaymentIntent.find({ workspaceId, purpose: 'prepaid_purchase', status: { $in: ['created', 'pending'] }, currency: { $ne: currency } }).select('metadata');
  for (const o of otherOrders) await releaseCoupon(o.metadata?.couponRedemptionId, 'replaced_other_currency');
  if (otherOrders.length) await PaymentIntent.updateMany({ _id: { $in: otherOrders.map((o) => o._id) } }, { $set: { status: 'cancelled' } });

  // Abandoned checkouts don't block a new one (and give their coupon back).
  const abandoned = await Subscription.find({ workspaceId, isExtra: { $ne: true }, status: 'incomplete' }).select('_id couponRedemptionId');
  for (const a of abandoned) await releaseCoupon(a.couponRedemptionId, 'checkout_abandoned');
  await Subscription.updateMany({ workspaceId, isExtra: { $ne: true }, status: 'incomplete' }, { $set: { status: 'cancelled', cancelReason: 'checkout_abandoned', endedAt: new Date() } });

  const now = new Date();
  const trialEligible = !afterPrepaid && !overTrial && plan.trialDays > 0 && await isTrialEligible(workspaceId, owner);
  const trialEnd = trialEligible ? new Date(now.getTime() + trialMs(plan.trialDays)) : undefined;
  const snapshot = snapshotFromQuote(quote, { configurationId: input.configurationId, coupon: coupon ? { type: coupon.type, value: coupon.value, maxDiscountMinor: coupon.maxDiscountMinor ?? null } : null });
  const recurring: Amounts = quote.recurring || taxFor(quote.monthlyMinor, gst);
  const maxAmountMinor = mandateMaxFor(quote.monthlyMinor, gst);

  let sub: ISubscription;
  try {
    sub = await Subscription.create({
      workspaceId,
      billingType: 'recurring',
      engine: 'ours',
      planCode: tierCode,
      modules,
      seats,
      termMonths: 1,
      priceSnapshot: snapshot,
      interval: 'month',
      currency,
      amountMinor: recurring.taxableMinor,
      taxMinor: recurring.taxMinor,
      totalMinor: recurring.totalMinor,
      gateway,
      status: afterPrepaid || overTrial ? 'scheduled' : 'incomplete',
      trialEnd,
      currentPeriodStart: afterPrepaid ? live!.currentPeriodEnd : overTrial ? now : undefined,
      nextChargeAt: trialEnd || (afterPrepaid ? live!.currentPeriodEnd : overTrial ? now : undefined),
      couponPending: !!coupon && quote.discountMinor > 0,
      mandate: { gateway, status: 'pending', maxAmountMinor, method: input.mandateMethod },
      renewalMode: 'auto',
      history: [{ at: now, to: afterPrepaid || overTrial ? 'scheduled' : 'incomplete', reason: afterPrepaid ? 'monthly_after_prepaid' : overTrial ? 'monthly_after_trial' : 'checkout_started', actor }],
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new BillingError(409, 'CHECKOUT_IN_PROGRESS', 'A checkout is already in progress — try again in a moment');
    throw err;
  }

  try {
    if (coupon && quote.discountMinor > 0) {
      const r = await reserveCoupon({ coupon, workspaceId, billingType: 'recurring', discountMinor: quote.discountMinor, currency, subscriptionId: sub._id });
      sub.couponRedemptionId = r._id as any;
    }
    const { mandate, checkout } = await adapter.createMandate(resolveContext(gateway), {
      customer: customerInfo(owner),
      reference: String(sub._id),
      currency,
      maxAmountMinor,
      method: input.mandateMethod,
      description: `${productName()} ${describeSnapshot(snapshot)} — monthly auto-pay`,
      returnUrl: appUrl(`/billing/return?gateway=${gateway}&subscription=${sub._id}`),
      firstChargeAt: sub.nextChargeAt,
    });
    sub.mandate = { gateway, reference: mandate.reference, customerId: mandate.customerId, method: mandate.method || input.mandateMethod, maxAmountMinor, status: 'pending', createdAt: now } as any;
    await sub.save();
    // The currency locks when the plan actually starts (refreshBillingCache), not on an abandoned checkout.
    await audit({ workspaceId, actor, action: 'subscription.checkout_started', targetType: 'Subscription', targetId: String(sub._id), after: { tierCode, modules, seats, gateway, billingType: 'recurring', configurationId: input.configurationId } });

    const firstCharge = monthlyChargeFor(quote.monthlyMinor, gst, quote.discountMinor);
    return {
      subscriptionId: String(sub._id),
      status: sub.status,
      billingType: 'recurring' as const,
      trial: trialEnd ? { days: Math.round(trialMs(plan.trialDays) / DAY), endsAt: trialEnd, modules, seats, usageTier: BASE_TIER } : null,
      startsAt: afterPrepaid ? live!.currentPeriodEnd : undefined,
      quote,
      lines,
      firstCharge: { ...firstCharge, currency, at: sub.nextChargeAt || now },
      mandate: { maxAmountMinor, currency, method: sub.mandate?.method },
      mandateNote: mandateNote(currency, recurring.totalMinor, sub.mandate?.method),
      checkoutSession: checkout,
    };
  } catch (err) {
    await releaseCoupon(sub.couponRedemptionId, 'checkout_failed');
    sub.status = 'cancelled';
    sub.cancelReason = 'checkout_failed';
    sub.endedAt = new Date();
    await sub.save().catch(() => undefined);
    throw err;
  }
}

// ─── mandate state ─────────────────────────────────────────────────────────

async function refundAuthPayment(sub: ISubscription, nm: NormalizedMandate): Promise<void> {
  if (!nm.authPaymentId || !(Number(nm.authAmountMinor) > 0)) return;
  try {
    await getAdapter(sub.mandate!.gateway).refund(resolveContext(sub.mandate!.gateway), {
      paymentId: nm.authPaymentId, amountMinor: Number(nm.authAmountMinor), currency: sub.currency,
      reason: 'Auto-pay authorisation refund', idempotencyKey: `auth_${sub._id}_${nm.authPaymentId}`,
    });
  } catch (err) {
    console.warn(`[billing] authorisation payment ${nm.authPaymentId} not refunded: ${(err as Error).message}`);
  }
}

/** Apply the gateway's view of a mandate to our subscription. Idempotent. */
export async function applyMandateState(subIn: ISubscription, nm: NormalizedMandate, actor: string): Promise<ISubscription> {
  const sub = (await Subscription.findById(subIn._id))!;
  if (sub.pendingMandate?.engine === 'ours' && sub.pendingMandate.reference && sub.pendingMandate.reference === nm.reference) {
    return applyReplacementMandate(sub, nm, actor);
  }
  if (!sub.mandate || (sub.mandate.reference && sub.mandate.reference !== nm.reference && sub.mandate.mandateId !== nm.mandateId)) return sub;
  const m = sub.mandate;
  const now = new Date();

  if (nm.status === 'active') {
    const firstTime = m.status !== 'active';
    m.mandateId = nm.mandateId || m.mandateId;
    m.customerId = nm.customerId || m.customerId;
    m.method = nm.method || m.method;
    if (nm.maxAmountMinor) m.maxAmountMinor = nm.maxAmountMinor;
    m.status = 'active';
    m.authorisedAt = m.authorisedAt || now;
    m.authPaymentId = nm.authPaymentId || m.authPaymentId;
    sub.markModified('mandate');
    sub.mandateReauthRequired = false;
    sub.renewalMode = 'auto';

    if (sub.status === 'incomplete') {
      if (sub.trialEnd) {
        pushHistory(sub, 'trialing', 'mandate_authorised', actor);
        sub.trialStart = now;
        sub.nextChargeAt = sub.trialEnd;
        await User.updateOne({ _id: sub.workspaceId }, { $set: { 'billing.trialUsedAt': now } });
        const first = computeNextCharge(sub).amounts;
        const what = sub.priceSnapshot ? describeSnapshot(sub.priceSnapshot) : sub.planCode;
        const firstFree = first.totalMinor < MIN_CHARGE_MINOR;
        await notifyOwner(sub.workspaceId, 'trial-started', 'Your free trial has started', firstFree
          ? `Your ${what} trial is active. With your coupon, your first paid month (from ${day(sub.trialEnd)}) is free; regular monthly charges start on ${day(addInterval(sub.trialEnd, 'month', 1))} unless you cancel before then.`
          : `Your ${what} trial is active. Your first charge of ${money(first.totalMinor, sub.currency)} will be on ${day(sub.trialEnd)} unless you cancel before then.`);
      } else {
        // No trial: access now, the first month is charged right away.
        pushHistory(sub, 'active', 'mandate_authorised', actor);
        sub.currentPeriodStart = now;
        sub.billingAnchorDay = now.getUTCDate(); // a new billing cycle starts today (F10)
        sub.currentPeriodEnd = addInterval(now, 'month', 1, sub.billingAnchorDay);
        sub.nextChargeAt = now;
      }
    }
    await sub.save();
    if (firstTime) await refundAuthPayment(sub, nm);
    await refreshBillingCache(sub.workspaceId);
    // A monthly plan bought over a free trial starts the moment its auto-pay is authorised (no 15-minute wait).
    if (sub.status === 'scheduled' && sub.currentPeriodStart && sub.currentPeriodStart.getTime() <= Date.now()) {
      const { runActivateScheduled } = await import('./prepaidService');
      await runActivateScheduled(new Date());
      return (await Subscription.findById(sub._id)) || sub;
    }
    return sub;
  }

  if (nm.status === 'failed' || nm.status === 'cancelled') {
    if (sub.status === 'incomplete') {
      pushHistory(sub, 'cancelled', nm.status === 'failed' ? 'mandate_failed' : 'mandate_cancelled', actor);
      sub.endedAt = now;
      m.status = nm.status;
      sub.markModified('mandate');
      await sub.save();
      await releaseCoupon(sub.couponRedemptionId, 'mandate_not_authorised');
      return sub;
    }
    if (m.status === nm.status) return sub;
    m.status = nm.status;
    sub.markModified('mandate');
    if (sub.status === 'scheduled') {
      pushHistory(sub, 'cancelled', 'mandate_lost_before_start', actor);
      sub.endedAt = now;
      await sub.save();
      await releaseCoupon(sub.couponRedemptionId, 'mandate_lost');
      return sub;
    }
    if (['active', 'past_due'].includes(sub.status) && sub.paidCount === 0 && !sub.trialStart) {
      // Access was opened on the strength of the mandate (no trial) and nothing has been paid: it ends now.
      pushHistory(sub, 'cancelled', 'mandate_lost_before_first_payment', actor);
      sub.endedAt = now;
      sub.nextChargeAt = undefined;
      await sub.save();
      await releaseCoupon(sub.couponRedemptionId, 'mandate_lost');
      await notifyOwner(sub.workspaceId, 'autopay-required', 'Your plan could not start',
        'Auto-pay was cancelled before the first payment, so the plan has been stopped. Choose a plan again from the Billing page — your data is safe.', '/dashboard/billing?action=choose-plan');
      await refreshBillingCache(sub.workspaceId);
      return sub;
    }
    if (['trialing', 'active', 'past_due'].includes(sub.status) && !sub.cancelAtPeriodEnd) {
      // The customer or their bank revoked the mandate. Access continues to the paid date; renewal needs a new one.
      sub.mandateReauthRequired = true;
      sub.renewalMode = 'manual';
      await sub.save();
      const due = sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd;
      await notifyOwner(sub.workspaceId, 'autopay-required', 'Auto-pay was cancelled',
        `Auto-pay for your plan was cancelled at your bank or payment app. Set it up again before ${day(due)} so your plan doesn't lapse.`,
        '/dashboard/billing?action=autopay');
      await refreshBillingCache(sub.workspaceId);
      return sub;
    }
    await sub.save();
    return sub;
  }

  // Still pending (eNACH can take a few days): just keep the ids we learned.
  if (nm.mandateId && !m.mandateId) { m.mandateId = nm.mandateId; sub.markModified('mandate'); }
  if (nm.customerId && !m.customerId) { m.customerId = nm.customerId; sub.markModified('mandate'); }
  await sub.save();
  return sub;
}

/** A new mandate (re-authorised, another gateway, or a legacy plan moving onto our engine) replaces the old one. */
async function applyReplacementMandate(sub: ISubscription, nm: NormalizedMandate, actor: string): Promise<ISubscription> {
  const pm = sub.pendingMandate!;
  if (nm.status === 'failed' || nm.status === 'cancelled') {
    sub.pendingMandate = null;
    await sub.save();
    return sub;
  }
  if (nm.status !== 'active') return sub;
  const oldMandate = sub.mandate ? { ...((sub.mandate as any).toObject?.() ?? sub.mandate) } : null;
  const oldGatewaySub = sub.engine !== 'ours' ? { gateway: sub.gateway, gatewaySubscriptionId: sub.gatewaySubscriptionId } : null;
  sub.mandate = {
    gateway: pm.gateway, reference: nm.reference, mandateId: nm.mandateId, customerId: nm.customerId || pm.customerId,
    method: nm.method || pm.method, maxAmountMinor: nm.maxAmountMinor || pm.maxAmountMinor, status: 'active',
    authorisedAt: new Date(), authPaymentId: nm.authPaymentId, createdAt: pm.createdAt,
  } as any;
  sub.gateway = pm.gateway;
  if (sub.engine !== 'ours') {
    sub.engine = 'ours';
    sub.priceSnapshot = sub.priceSnapshot || legacySnapshot(sub);
    sub.markModified('priceSnapshot');
    sub.interval = 'month';
    sub.gatewaySubscriptionId = undefined;
    sub.gatewayPlanId = undefined;
  }
  sub.nextChargeAt = sub.status === 'past_due' ? new Date() : (pm.firstChargeAt || sub.nextChargeAt || sub.currentPeriodEnd || sub.trialEnd);
  if (sub.status === 'past_due') { sub.retryCount = 0; sub.noticeSentFor = undefined; }
  sub.renewalMode = 'auto';
  sub.mandateReauthRequired = false;
  sub.pendingMandate = null;
  sub.history.push({ at: new Date(), from: sub.status, to: sub.status, reason: `autopay_set_up:${pm.gateway}`, actor } as any);
  await sub.save();
  await refundAuthPayment(sub, nm);
  if (oldMandate && oldMandate.mandateId !== nm.mandateId) await revokeMandateQuietly(oldMandate, 'replaced by a new mandate');
  if (oldGatewaySub?.gatewaySubscriptionId) await cancelGatewaySubscriptionQuietly(oldGatewaySub, 'moved to our recurring engine');
  await refreshBillingCache(sub.workspaceId);
  return sub;
}

async function findByMandate(gateway: GatewayCode, nm?: NormalizedMandate, reference?: string): Promise<ISubscription | null> {
  const or: Record<string, unknown>[] = [];
  if (nm?.reference) or.push({ 'mandate.reference': nm.reference }, { 'pendingMandate.reference': nm.reference });
  if (nm?.mandateId) or.push({ 'mandate.mandateId': nm.mandateId });
  if (or.length) {
    const hit = await Subscription.findOne({ $or: or, $and: [{ $or: [{ 'mandate.gateway': gateway }, { 'pendingMandate.gateway': gateway }] }] }).sort({ createdAt: -1 });
    if (hit) return hit;
  }
  if (reference && mongoose.Types.ObjectId.isValid(reference)) {
    const byRef = await Subscription.findById(reference);
    if (byRef && (byRef.mandate?.gateway === gateway || byRef.pendingMandate?.gateway === gateway)) return byRef;
  }
  return null;
}

/** Re-read a mandate from the gateway and apply it. */
async function syncMandate(sub: ISubscription, actor: string, hint: { paymentId?: string } = {}): Promise<ISubscription> {
  const pending = sub.pendingMandate?.engine === 'ours' && sub.pendingMandate.reference ? sub.pendingMandate : null;
  const gateway = (pending?.gateway || sub.mandate?.gateway)!;
  const reference = pending?.reference || sub.mandate?.reference;
  if (!gateway || !reference) return sub;
  const nm = await getAdapter(gateway).fetchMandate(resolveContext(gateway), reference, {
    paymentId: hint.paymentId,
    customerId: pending?.customerId || sub.mandate?.customerId,
    mandateId: pending ? undefined : sub.mandate?.mandateId,
  });
  return applyMandateState(sub, nm, actor);
}

/** Webhook: token / mandate events. Always re-fetches the truth from the gateway. */
export async function handleMandateEvent(gateway: GatewayCode, event: GatewayEvent): Promise<boolean> {
  const sub = await findByMandate(gateway, event.mandate, event.reference);
  if (!sub) return false;
  await syncMandate(sub, `webhook:${gateway}`, { paymentId: event.mandate?.authPaymentId });
  return true;
}

/** Cashfree reports on-demand mandates through subscription status events. */
export async function handleMandateSubscriptionEvent(gateway: GatewayCode, event: GatewayEvent): Promise<boolean> {
  const id = event.subscription?.id;
  if (!id) return false;
  const sub = await Subscription.findOne({
    $or: [
      { 'mandate.gateway': gateway, 'mandate.reference': id },
      { 'mandate.gateway': gateway, 'mandate.mandateId': id },
      { 'pendingMandate.gateway': gateway, 'pendingMandate.reference': id },
    ],
  });
  if (!sub) return false;
  if (event.type === 'subscription.charged' || event.type === 'subscription.charge_failed') return true; // charges are matched by intent id
  await syncMandate(sub, `webhook:${gateway}`);
  return true;
}

/** Browser callback after the customer authorised the mandate. */
export async function verifyMandateCallback(workspaceId: Id, payload: Record<string, any>) {
  const gateway = String(payload.gateway || '') as GatewayCode;
  if (!['razorpay', 'cashfree', 'paypal'].includes(gateway)) return null;
  // Gateways that run monthly plans through a gateway-held subscription (real PayPal) take the other path.
  if (!getAdapter(gateway).capabilities.merchantInitiatedRecurring) return null;
  const verdict = await getAdapter(gateway).verifyCheckoutCallback(resolveContext(gateway), payload);
  if (!verdict.ok) throw new BillingError(400, 'SIGNATURE_INVALID', 'Payment confirmation could not be verified');
  const ref = verdict.reference;
  let sub = ref ? await Subscription.findOne({ workspaceId, $or: [{ 'mandate.reference': ref }, { 'pendingMandate.reference': ref }] }) : null;
  if (!sub && payload.subscription && mongoose.Types.ObjectId.isValid(payload.subscription)) {
    const byId = await Subscription.findOne({ _id: payload.subscription, workspaceId });
    if (byId?.mandate?.reference || byId?.pendingMandate?.reference) sub = byId;
  }
  if (!sub) return null;
  const fresh = await syncMandate(sub, `owner:${workspaceId}`, { paymentId: verdict.paymentId });
  return {
    kind: 'subscription' as const,
    subscriptionId: String(fresh._id),
    status: fresh.status,
    mandateStatus: fresh.mandate?.status,
    pendingMandate: !!fresh.pendingMandate,
    trialEnd: fresh.trialEnd,
    nextChargeAt: fresh.nextChargeAt,
  };
}

/** Status poll for the return page. */
export async function pollMandate(sub: ISubscription) {
  const needsSync = sub.status === 'incomplete' || sub.mandate?.status === 'pending' || (sub.pendingMandate?.engine === 'ours');
  const fresh = needsSync ? await syncMandate(sub, 'poll').catch((err) => { console.warn('[billing] mandate sync failed', err.message); return sub; }) : sub;
  return { kind: 'subscription', status: fresh.status, mandateStatus: fresh.mandate?.status, pendingMandate: !!fresh.pendingMandate, trialEnd: fresh.trialEnd, currentPeriodEnd: fresh.currentPeriodEnd, nextChargeAt: fresh.nextChargeAt };
}

// ─── set up auto-pay again / switch gateway / move a legacy plan over ──────

export async function setupMandate(workspaceId: Id, actor: string, input: { gateway: string; method?: string }) {
  const sub = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  if (!sub) throw new BillingError(409, 'NO_ACTIVE_PLAN', 'There is no plan to set up auto-pay for.');
  if (sub.gateway === 'manual') throw new BillingError(409, 'MANUAL_BILLING', 'This workspace is billed manually — contact support');
  if (sub.billingType === 'prepaid') throw new BillingError(409, 'PREPAID_NO_AUTOPAY', 'Prepaid plans don’t auto-renew. Renew from the Billing page, or switch to monthly.');
  if (sub.engine !== 'ours' && sub.interval === 'year') throw new BillingError(409, 'ANNUAL_LEGACY', 'Your annual plan renews by payment — choose a prepaid term when it’s due.');
  const gateway = await assertGatewayAllowed(sub.currency as BillingCurrency, input.gateway);
  const adapter = getAdapter(gateway);
  if (!adapter.capabilities.merchantInitiatedRecurring) {
    const { setupGatewayAutoPay } = await import('./subscriptionService');
    return setupGatewayAutoPay(sub, actor, gateway);
  }
  if (sub.engine === 'ours' && sub.mandate?.status === 'active' && sub.mandate.gateway === gateway && !sub.mandateReauthRequired && !input.method) {
    throw new BillingError(409, 'AUTOPAY_ALREADY_ACTIVE', 'Auto-pay is already set up with this payment method');
  }
  const owner = await loadOwner(workspaceId);
  // The ceiling covers the plan as it will be with EVERYTHING pending applied (the customer's change and the platform's reprice),
  // and never less than today's price — the same composition the charge uses.
  const nextSnapshot = pendingSnapshotOf(sub);
  const maxAmountMinor = Math.max(mandateMaxFor(nextSnapshot.monthlyMinor, snapshotGst(nextSnapshot)), mandateMaxFor(monthlyOf(sub), subGst(sub)));
  const firstChargeAt = sub.status === 'past_due' ? new Date() : (sub.nextChargeAt || (sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd));
  const { mandate, checkout } = await adapter.createMandate(resolveContext(gateway), {
    customer: customerInfo(owner),
    reference: String(sub._id),
    currency: sub.currency as BillingCurrency,
    maxAmountMinor,
    method: input.method,
    description: `${productName()} ${describeSnapshot(nextSnapshot)} — monthly auto-pay`,
    returnUrl: appUrl(`/billing/return?gateway=${gateway}&subscription=${sub._id}`),
    firstChargeAt,
  });
  sub.pendingMandate = { gateway, engine: 'ours', reference: mandate.reference, customerId: mandate.customerId, method: mandate.method || input.method, maxAmountMinor, firstChargeAt, createdAt: new Date() };
  await sub.save();
  await audit({ workspaceId, actor, action: 'subscription.autopay_started', targetType: 'Subscription', targetId: String(sub._id), after: { gateway, method: input.method } });
  return { subscriptionId: String(sub._id), checkoutSession: checkout, firstChargeAt, mandate: { maxAmountMinor, currency: sub.currency } };
}

// ─── the scheduler ─────────────────────────────────────────────────────────

/**
 * The plan with everything pending applied (customer change AND reprice), whenever they fall due — for
 * the mandate ceiling and "what will I be charged" summaries.
 */
export function pendingSnapshotOf(sub: ISubscription): IPriceSnapshot {
  const { change, reprice } = splitPending(sub.pendingChange as any, sub.pendingReprice as any);
  const current = sub.priceSnapshot || legacySnapshot(sub);
  return composeNext({ current, change, reprice, due: new Date(8.64e15 - 1e9) }).snapshot;
}

/** What the next monthly charge is: amount, period and any change that takes effect with it. */
export function computeNextCharge(sub: ISubscription, now = new Date()) {
  const due = sub.nextChargeAt || now;
  const current: IPriceSnapshot = sub.priceSnapshot || legacySnapshot(sub);
  // The customer's own pending snapshot (if due), then the platform's reprice (if due) on top of it.
  const { change, reprice } = splitPending(sub.pendingChange as any, sub.pendingReprice as any);
  const composed = composeNext({ current, change, reprice, due });
  // An unused monthly coupon is worked out NOW from its terms, on the plan that is actually charged (F06).
  const snap: IPriceSnapshot = sub.couponPending ? carryCoupon(current, composed.snapshot) : composed.snapshot;
  const discount = sub.couponPending ? pendingCouponDiscount(snap) : 0;
  const amounts = monthlyChargeFor(snap.monthlyMinor, snapshotGst(snap), discount);
  const changed = composed.changeApplied || composed.repriceApplied;
  return {
    amounts,
    snapshotAfter: changed ? snap : undefined,
    changeApplied: composed.changeApplied,
    repriceApplied: composed.repriceApplied,
    discountMinor: amounts.discountMinor,
    period: periodForNextCharge(sub, now),
    due,
  };
}

async function each<T>(items: T[], fn: (t: T) => Promise<void>, label: string): Promise<number> {
  let n = 0;
  for (const it of items) {
    try { await fn(it); n++; } catch (err) { console.error(`[billingJobs] ${label} failed`, err); }
  }
  return n;
}

/**
 * Every 15 minutes. For each monthly plan whose next debit is near:
 *   1. send the pre-debit notice (amount + date) at least 24 h before the debit;
 *   2. at the debit time (minus the gateway's own notice lead for UPI / Cashfree)
 *      charge the mandate for exactly what is owed, once.
 */
export async function runChargeScheduler(now = new Date()): Promise<number> {
  const horizon = new Date(now.getTime() + 26 * HOUR + PRE_DEBIT_NOTICE_HOURS * HOUR + HOUR);
  const subs = await Subscription.find({
    engine: 'ours',
    billingType: 'recurring',
    status: { $in: ['trialing', 'active', 'past_due'] },
    cancelAtPeriodEnd: false,
    'mandate.status': 'active',
    nextChargeAt: { $lte: horizon },
  }).limit(500);
  return each(subs, async (sub) => { await scheduleOne(sub, now); }, 'chargeScheduler');
}

async function scheduleOne(sub: ISubscription, now: Date): Promise<void> {
  await ensureCouponTerms(sub); // an older unused coupon gets its terms before the charge is worked out (F06)
  const m = sub.mandate!;
  const due = sub.nextChargeAt!;
  const lead = chargeLeadMs(m.gateway, m.method);
  const initiateAt = due.getTime() - lead;
  const next = computeNextCharge(sub, now);
  const currency = sub.currency as BillingCurrency;

  // In flight already? Leave it to the webhook / reconcile — or re-raise THE SAME intent
  // if the gateway call never answered (adapters are idempotent per intent, so no double debit).
  if (sub.chargeIntentId) {
    const inFlight = await PaymentIntent.findById(sub.chargeIntentId);
    if (inFlight && inFlight.status === 'created' && !inFlight.gatewayOrderId && !inFlight.gatewayPaymentId) {
      if (now.getTime() - inFlight.createdAt.getTime() > DAY) {
        // A day of unanswered re-sends: count it as a failed attempt so retries / dunning move on.
        await confirmIntent(inFlight, { status: 'failed', errorCode: 'NO_RESULT', errorMessage: 'The payment provider did not respond', amountMinor: inFlight.totalMinor, currency: inFlight.currency }, { actor: 'chargeScheduler' });
        return;
      }
      if (now.getTime() - inFlight.updatedAt.getTime() > 10 * 60_000) await sendCharge(sub, inFlight, inFlight.chargeFor || due);
      return;
    }
    if (inFlight && ['created', 'pending', 'needs_review'].includes(inFlight.status)) return;
    await Subscription.updateOne({ _id: sub._id, chargeIntentId: sub.chargeIntentId }, { $unset: { chargeIntentId: 1 } });
  }
  // The owner is paying this period through checkout right now — don't also debit the mandate.
  // (Only a checkout opened in the last 30 minutes — an abandoned one must not hold retries back.)
  if (await PaymentIntent.exists({ subscriptionId: sub._id, purpose: 'renewal_paynow', status: { $in: ['created', 'pending'] }, createdAt: { $gt: new Date(now.getTime() - 30 * 60_000) } })) return;

  // Nothing to collect (e.g. a coupon covers the whole month): move the period on without a debit.
  if (next.amounts.totalMinor < MIN_CHARGE_MINOR) {
    if (now.getTime() >= due.getTime()) await advanceWithoutCharge(sub, next);
    return;
  }

  // Over the mandate ceiling → ask for a new authorisation instead of charging.
  if (m.maxAmountMinor && next.amounts.totalMinor > m.maxAmountMinor) {
    if (!sub.mandateReauthRequired) {
      sub.mandateReauthRequired = true;
      await sub.save();
      await notifyOwner(sub.workspaceId, 'autopay-required', 'Please authorise auto-pay again',
        `Your next charge of ${money(next.amounts.totalMinor, currency)} on ${day(due)} is above your auto-pay limit of ${money(m.maxAmountMinor, currency)}. Authorise auto-pay again from the Billing page.`,
        '/dashboard/billing?action=autopay');
    }
    return;
  }

  // 1. Pre-debit notice, ≥ 24 h before the debit — for exactly the amount that will be debited.
  const noticed = sub.noticeSentFor && sub.noticeSentFor.getTime() === due.getTime() && sub.noticeAmountMinor === next.amounts.totalMinor;
  if (!noticed) {
    if (now.getTime() < initiateAt - PRE_DEBIT_NOTICE_HOURS * HOUR && lead === 0) return; // too early for the notice
    const claimed = await Subscription.findOneAndUpdate(
      { _id: sub._id, $or: [{ noticeSentFor: { $exists: false } }, { noticeSentFor: null }, { noticeSentFor: { $ne: due } }, { noticeAmountMinor: { $ne: next.amounts.totalMinor } }] },
      { $set: { noticeSentFor: due, noticeSentAt: now, noticeAmountMinor: next.amounts.totalMinor } },
      { returnDocument: 'after' }
    );
    if (!claimed) return;
    const what = next.snapshotAfter ? describeSnapshot(next.snapshotAfter) : (sub.priceSnapshot ? describeSnapshot(sub.priceSnapshot) : `${sub.planCode} plan`);
    const debitDay = lead === 0 ? new Date(Math.max(due.getTime(), now.getTime() + PRE_DEBIT_NOTICE_HOURS * HOUR)) : due;
    await notifyOwner(sub.workspaceId, 'pre-debit-notice', 'Upcoming auto-debit',
      `${money(next.amounts.totalMinor, currency)} (incl. GST) will be debited on or after ${day(debitDay)} for your ${what}, ${day(next.period.start)} to ${day(next.period.end)}. Cancel from the Billing page before then if you don't want to continue.`);
    if (lead === 0) return; // card / eNACH: charge on a later run, ≥ 24 h after this notice
    sub = claimed;
  }

  // 2. Charge.
  if (now.getTime() < initiateAt) return;
  if (lead === 0 && sub.noticeSentAt && now.getTime() < sub.noticeSentAt.getTime() + PRE_DEBIT_NOTICE_HOURS * HOUR) return;
  await raiseCharge(sub, next, now);
}

/** Advance a period whose charge is ₹0 (fully discounted) — no debit, the coupon is used up. */
async function advanceWithoutCharge(sub: ISubscription, next: ReturnType<typeof computeNextCharge>): Promise<void> {
  const fresh = await Subscription.findOne({ _id: sub._id, nextChargeAt: next.due });
  if (!fresh) return;
  if (next.snapshotAfter) {
    const { applySnapshot } = await import('./paymentEffects');
    applySnapshot(fresh, next.snapshotAfter);
    // Only what was just applied is cleared: a customer's downgrade that isn't due yet stays, and so does a later reprice.
    if (next.changeApplied) fresh.pendingChange = null;
    if (next.repriceApplied) fresh.pendingReprice = null;
    // A legacy reprice stored in pendingChange is consumed too.
    if (next.repriceApplied && fresh.pendingChange?.reason === 'reprice') fresh.pendingChange = null;
  }
  if (fresh.status !== 'active') pushHistory(fresh, 'active', 'period_fully_discounted', 'chargeScheduler');
  // The first period was settled at ₹0 by a coupon: no payment will ever be the "first paid" one,
  // so the partner's subscription.created is sent now. No invoice.paid — nothing was received,
  // so there is no commission for this period (commission follows the amount actually received).
  const firstSettled = fresh.paidCount === 0;
  if (!fresh.billingAnchorDay) fresh.billingAnchorDay = next.period.start.getUTCDate();
  fresh.currentPeriodStart = next.period.start;
  fresh.currentPeriodEnd = next.period.end;
  fresh.nextChargeAt = next.period.end;
  fresh.paidCount += 1; // a settled period, even at ₹0 — the next charge is for the NEXT period
  fresh.lastPaymentAt = new Date();
  fresh.noticeSentFor = undefined;
  fresh.retryCount = 0;
  fresh.pastDueSince = undefined;
  fresh.graceEndsAt = undefined;
  if (fresh.couponPending) {
    fresh.couponPending = false;
    const ok = await redeemCoupon(fresh.couponRedemptionId, { discountMinor: next.discountMinor });
    if (!ok) await audit({ workspaceId: fresh.workspaceId, actor: 'chargeScheduler', action: 'coupon.redeem_failed', targetType: 'Subscription', targetId: String(fresh._id) });
  }
  await fresh.save();
  if (firstSettled) {
    const { firstPaidPartnerEvent } = await import('./paymentEffects');
    const { enqueuePartnerEvent, dispatchWorkspace } = await import('../partnerBillingService');
    await enqueuePartnerEvent({ ...firstPaidPartnerEvent(fresh), workspaceId: fresh.workspaceId })
      .catch((err) => console.error('[billing] partner event failed', err));
    void dispatchWorkspace(fresh.workspaceId as any);
  }
  await audit({ workspaceId: fresh.workspaceId, actor: 'chargeScheduler', action: 'subscription.period_without_charge', targetType: 'Subscription', targetId: String(fresh._id), after: next.period });
  await refreshBillingCache(fresh.workspaceId);
}

async function raiseCharge(sub: ISubscription, next: ReturnType<typeof computeNextCharge>, now: Date): Promise<void> {
  const m = sub.mandate!;
  const currency = sub.currency as BillingCurrency;
  // One intent per subscription + debit date + attempt, so a duplicate run can never create a second charge.
  const idempotencyKey = `rc_${sub._id}_${next.due.getTime()}_${sub.retryCount}`;
  const existing = await PaymentIntent.findOne({ idempotencyKey });
  if (existing) {
    if (['created', 'pending', 'needs_review', 'succeeded'].includes(existing.status)) {
      await Subscription.updateOne({ _id: sub._id, $or: [{ chargeIntentId: { $exists: false } }, { chargeIntentId: null }] }, { $set: { chargeIntentId: existing._id } });
    }
    return;
  }
  const intent = await PaymentIntent.create({
    workspaceId: sub.workspaceId,
    ownerType: 'platform',
    purpose: 'recurring_charge',
    subscriptionId: sub._id,
    metadata: {
      subscriptionId: String(sub._id),
      periodStart: next.period.start,
      periodEnd: next.period.end,
      snapshotAfter: next.snapshotAfter,
      changeApplied: next.changeApplied,
      repriceApplied: next.repriceApplied,
      discountMinor: next.discountMinor,
      attempt: sub.retryCount + 1,
    },
    currency,
    amountMinor: next.amounts.taxableMinor,
    taxMinor: next.amounts.taxMinor,
    totalMinor: next.amounts.totalMinor,
    gateway: m.gateway,
    chargeFor: next.due,
    idempotencyKey,
    expiresAt: new Date(now.getTime() + 7 * DAY),
  }).catch(async (err) => {
    if ((err as { code?: number }).code === 11000) return null; // another server got here first
    throw err;
  });
  if (!intent) return;
  // Claim the slot: one charge in flight per subscription, across every server.
  const claimed = await Subscription.findOneAndUpdate(
    { _id: sub._id, $or: [{ chargeIntentId: { $exists: false } }, { chargeIntentId: null }] },
    { $set: { chargeIntentId: intent._id } },
    { returnDocument: 'after' }
  );
  if (!claimed) { intent.status = 'cancelled'; await intent.save(); return; }
  await sendCharge(claimed, intent, next.due);
}

/** Ask the gateway to debit for an intent. Safe to call again for the same intent (adapters are idempotent per intent). */
async function sendCharge(sub: ISubscription, intent: IPaymentIntent, due: Date): Promise<void> {
  const m = sub.mandate!;
  const currency = intent.currency as BillingCurrency;
  const meta = intent.metadata || {};
  const owner = await loadOwner(sub.workspaceId);
  try {
    const res = await getAdapter(m.gateway).chargeMandate(resolveContext(m.gateway), {
      mandateId: m.mandateId!,
      customerId: m.customerId,
      customer: customerInfo(owner),
      amountMinor: intent.totalMinor,
      currency,
      intentId: String(intent._id),
      description: `${productName()} ${day(meta.periodStart ? new Date(meta.periodStart) : due)} to ${day(meta.periodEnd ? new Date(meta.periodEnd) : undefined)}`,
      debitAt: due,
    });
    intent.gatewayOrderId = res.orderId;
    intent.gatewayPaymentId = res.paymentId;
    intent.status = 'pending';
    intent.attempts.push({ at: new Date(), status: 'charge_raised', gatewayRef: res.paymentId || res.orderId } as any);
    await intent.save();
    await audit({ workspaceId: sub.workspaceId, actor: 'chargeScheduler', action: 'subscription.charge_raised', targetType: 'PaymentIntent', targetId: String(intent._id), after: { amountMinor: intent.totalMinor, currency, due } });
    // Settled at once (card / eNACH): read the result from the gateway — never trust our own numbers for it.
    if (res.status === 'succeeded' || res.status === 'failed') await refreshIntent(intent);
  } catch (err) {
    const permanent = err instanceof GatewayError && !!err.status && err.status < 500 && err.status !== 429;
    if (permanent) {
      // The gateway refused the charge (revoked token, over limit …): a failed attempt, handled like a declined debit.
      await confirmIntent(intent, { status: 'failed', errorCode: (err as GatewayError).code || 'CHARGE_REFUSED', errorMessage: (err as Error).message, amountMinor: intent.totalMinor, currency }, { actor: 'chargeScheduler' });
    } else {
      // Timeout / gateway down: we don't know whether it was raised. Keep THIS intent and the slot;
      // the next run re-sends the same intent, which the adapter de-duplicates.
      intent.attempts.push({ at: new Date(), status: 'raise_unknown', errorMessage: (err as Error).message } as any);
      intent.markModified('attempts');
      await intent.save();
      throw err;
    }
  }
}

/** A monthly charge failed: past due with a 7-day grace, and the next retry scheduled. */
export async function onRecurringChargeFailed(intent: IPaymentIntent, p: NormalizedPayment): Promise<void> {
  const sub = intent.subscriptionId ? await Subscription.findById(intent.subscriptionId) : null;
  if (!sub) return;
  if (sub.chargeIntentId && String(sub.chargeIntentId) !== String(intent._id)) return; // an older attempt
  const now = new Date();
  sub.chargeIntentId = undefined;
  sub.noticeSentFor = undefined;
  if (sub.status === 'trialing' || sub.status === 'active') {
    pushHistory(sub, 'past_due', 'charge_failed', 'chargeScheduler');
    sub.pastDueSince = now;
    // A plan that never paid and had no trial only keeps access while the first two retries run.
    const neverPaid = sub.paidCount === 0 && !sub.trialStart;
    sub.graceEndsAt = new Date(now.getTime() + (neverPaid ? Math.min(3, graceDays()) : graceDays()) * DAY);
    sub.remindersSent = [];
    sub.retryCount = 0;
    await notifyOwner(sub.workspaceId, 'payment-failed', 'Payment failed',
      `We couldn't collect ${money(intent.totalMinor, intent.currency)} for your plan${p.errorMessage ? ` (${p.errorMessage})` : ''}. We'll try again over the next few days — or pay now to keep full access after ${day(sub.graceEndsAt)}. Your data is safe.`,
      '/dashboard/billing?action=pay-now');
  }
  if (sub.status === 'past_due') {
    sub.retryCount += 1;
    const offset = CHARGE_RETRY_DAYS[sub.retryCount - 1];
    sub.nextChargeAt = offset !== undefined ? new Date((sub.pastDueSince || now).getTime() + offset * DAY) : undefined;
    if (/mandate|token|revok|cancel|limit|exceed/i.test(`${p.errorCode || ''} ${p.errorMessage || ''}`)) {
      sub.mandateReauthRequired = true;
    }
  }
  await sub.save();
  await refreshBillingCache(sub.workspaceId);
}

// ─── pay now, charges for changes ──────────────────────────────────────────

/** Past due on our engine: pay what the next charge would be, through checkout. The mandate stays. */
export async function payNowRecurring(sub: ISubscription, actor: string, gateway: GatewayCode) {
  if (sub.chargeIntentId) {
    const inFlight = await PaymentIntent.findById(sub.chargeIntentId).select('status');
    if (inFlight && ['created', 'pending'].includes(inFlight.status)) {
      throw new BillingError(409, 'CHARGE_IN_PROGRESS', 'A payment for this period is already being processed — check back in a little while');
    }
  }
  const next = computeNextCharge(sub);
  await PaymentIntent.updateMany({ workspaceId: sub.workspaceId, subscriptionId: sub._id, purpose: 'renewal_paynow', status: { $in: ['created', 'pending'] } }, { $set: { status: 'cancelled' } });
  const { intent, checkout } = await startOrder({
    workspaceId: sub.workspaceId,
    purpose: 'renewal_paynow',
    gateway,
    currency: sub.currency as BillingCurrency,
    amountMinor: next.amounts.taxableMinor,
    taxMinor: next.amounts.taxMinor,
    subscriptionId: sub._id,
    description: `${productName()} plan — ${day(next.period.start)} to ${day(next.period.end)}`,
    metadata: { subscriptionId: String(sub._id), periodStart: next.period.start, periodEnd: next.period.end, snapshotAfter: next.snapshotAfter, changeApplied: next.changeApplied, repriceApplied: next.repriceApplied, discountMinor: next.discountMinor },
  });
  await audit({ workspaceId: sub.workspaceId, actor, action: 'subscription.pay_now_started', targetType: 'PaymentIntent', targetId: String(intent._id) });
  return { intentId: String(intent._id), checkoutSession: checkout, amount: { ...next.amounts, currency: sub.currency }, periodStart: next.period.start, periodEnd: next.period.end };
}

/**
 * Charge a prorated change. Card and eNACH mandates debit at once, so the
 * same mandate is used (no extra checkout). UPI Autopay and Cashfree need
 * 24 h notice before any debit, so those pay through checkout instead and the
 * change opens as soon as that payment lands.
 */
export async function chargeForChange(sub: ISubscription, input: { amounts: Amounts; snapshotAfter: IPriceSnapshot; deferredAfter?: IPriceSnapshot | null; description: string; gateway?: GatewayCode; actor: string }) {
  const m = sub.mandate;
  const instant = sub.engine === 'ours' && m?.status === 'active' && m.gateway === 'razorpay' && (m.method === 'card' || m.method === 'emandate')
    && (!m.maxAmountMinor || input.amounts.totalMinor <= m.maxAmountMinor) && (!input.gateway || input.gateway === m.gateway);
  const currency = sub.currency as BillingCurrency;
  await PaymentIntent.updateMany({ workspaceId: sub.workspaceId, subscriptionId: sub._id, purpose: 'plan_change', status: { $in: ['created', 'pending'] } }, { $set: { status: 'cancelled' } });
  if (!instant) {
    const gateway = input.gateway || m?.gateway || sub.gateway;
    const { intent, checkout } = await startOrder({
      workspaceId: sub.workspaceId, purpose: 'plan_change', gateway, currency,
      amountMinor: input.amounts.taxableMinor, taxMinor: input.amounts.taxMinor, subscriptionId: sub._id,
      description: input.description, metadata: { subscriptionId: String(sub._id), snapshotAfter: input.snapshotAfter, ...(input.deferredAfter ? { deferredAfter: input.deferredAfter } : {}) },
    });
    return { intentId: String(intent._id), viaMandate: false, checkoutSession: checkout };
  }
  const owner = await loadOwner(sub.workspaceId);
  const intent = await PaymentIntent.create({
    workspaceId: sub.workspaceId, ownerType: 'platform', purpose: 'plan_change', subscriptionId: sub._id,
    metadata: { subscriptionId: String(sub._id), snapshotAfter: input.snapshotAfter, ...(input.deferredAfter ? { deferredAfter: input.deferredAfter } : {}) },
    currency, amountMinor: input.amounts.taxableMinor, taxMinor: input.amounts.taxMinor, totalMinor: input.amounts.totalMinor,
    gateway: m!.gateway, idempotencyKey: `pc_${uuid()}`, expiresAt: new Date(Date.now() + 7 * DAY), // eNACH can take days to settle
  });
  try {
    const res = await getAdapter(m!.gateway).chargeMandate(resolveContext(m!.gateway), {
      mandateId: m!.mandateId!, customerId: m!.customerId, customer: customerInfo(owner),
      amountMinor: intent.totalMinor, currency, intentId: String(intent._id), description: input.description, debitAt: new Date(),
    });
    intent.gatewayOrderId = res.orderId;
    intent.gatewayPaymentId = res.paymentId;
    intent.status = 'pending';
    await intent.save();
  } catch (err) {
    intent.status = 'failed';
    intent.attempts.push({ at: new Date(), status: 'raise_failed', errorMessage: (err as Error).message } as any);
    await intent.save();
    throw err;
  }
  await audit({ workspaceId: sub.workspaceId, actor: input.actor, action: 'subscription.change_charged', targetType: 'PaymentIntent', targetId: String(intent._id) });
  return { intentId: String(intent._id), viaMandate: true, checkoutSession: null };
}

// ─── stuck charges ─────────────────────────────────────────────────────────

/** Charges raised but not resolved after a while → re-read from the gateway. */
export async function reconcileCharges(now = new Date()): Promise<number> {
  const stuck = await PaymentIntent.find({
    purpose: { $in: ['recurring_charge', 'plan_change'] },
    status: 'pending',
    updatedAt: { $lte: new Date(now.getTime() - 30 * 60_000) },
    createdAt: { $gte: new Date(now.getTime() - 10 * DAY) },
  }).limit(200);
  const { refreshIntent } = await import('./paymentService');
  return each(stuck, async (i) => {
    await refreshIntent(i);
    // Still pending a week on → treat as failed so dunning and retries can run.
    const fresh = await PaymentIntent.findById(i._id);
    if (fresh && fresh.status === 'pending' && fresh.createdAt.getTime() < now.getTime() - 7 * DAY) {
      await confirmIntent(fresh, { status: 'failed', errorCode: 'NO_RESULT', errorMessage: 'No result from the bank after 7 days', amountMinor: fresh.totalMinor, currency: fresh.currency }, { actor: 'reconcile' });
    }
  }, 'reconcileCharges');
}

export async function planLimitsFor(tierCode: string): Promise<PlanLimitsDoc | undefined> {
  return (await getPlans()).get(tierCode)?.limits as PlanLimitsDoc | undefined;
}
