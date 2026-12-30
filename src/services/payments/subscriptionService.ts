/**
 * The subscription lifecycle facade (BILLING_V2_PLAN.md §6). Our Subscription
 * row is the source of truth for access.
 *
 *   monthly, INR   → recurringEngine.ts (our own engine: mandate + chargeScheduler)
 *   monthly, USD   → PayPal's own subscription (engine 'gateway', this file)
 *   prepaid        → prepaidService.ts (orders; the finaliser creates the row)
 *   any payment    → paymentService.finalizePayment()
 *
 * This file owns what spans billing types: catalogue, quotes, the current
 * plan, plan / module changes, cancel and reactivate, pay-now, the
 * gateway-run (PayPal / legacy v1) subscription handlers, the lifecycle jobs
 * and the SuperAdmin overrides. Every state change ends with
 * refreshBillingCache(), which updates User.billing and drops the
 * entitlement cache so access changes the moment money does.
 */
import mongoose from 'mongoose';
import Subscription, { ISubscription, IPriceSnapshot, SubscriptionStatus } from '../../models/Subscription';
import PaymentIntent from '../../models/PaymentIntent';
import { IPlan } from '../../models/Plan';
import { IUser } from '../../models/User';
import { BillingCurrency, BillingInterval, PlanLimitsDoc, PlanTier, PREPAID_TERMS, BASE_TIER, BILLING_CURRENCIES, FREE_OWNER_SEATS } from '../../config/plans';
import { LIVE_MODULE_KEYS, normaliseModules, ModuleKey, canonicalModuleKey } from '../../config/billingModules';
import {
  GatewayCode, appUrl, graceDays, DUNNING_REMINDER_DAYS, TRIAL_ENDING_NOTICE_DAYS, mandateAutoDebitLimitMinor,
  GATEWAY_CURRENCIES, PAYMENT_METHODS, mandateCeilingMultiplier, productName, demoPaymentsEnabled,
} from '../../config/payments';
import { getAdapter, eligibleGateways, gatewayChoices } from './gatewayRegistry';
import { resolveContext } from './credentials';
import { GatewayEvent, NormalizedSubscription, CheckoutDescriptor } from './types';
import { splitChange } from './changeSplit';
import { Quote, taxFor, MIN_CHARGE_MINOR, proratedIncrease, monthlyChargeFor, quoteLines } from './pricing';
import { addInterval, remainingFraction, roundToMajor } from './proration';
import { startOrder, refreshIntent, finalizePayment, recordAttempt } from './paymentService';
import {
  BillingError, loadOwner, customerInfo, billingCurrencyFor, suggestedCurrencyFor, gstFor, pushHistory, notifyOwner, refreshBillingCache, audit, money, day,
} from './billingSupport';
import { getPlans, checkFits, seatsUsed } from '../entitlementService';
import { enqueuePartnerEvent, dispatchWorkspace } from '../partnerBillingService';
import { catalogueFor, quotePurchase, isTrialEligible, termOptions, getModules } from './catalogService';
import { releaseCoupon, releaseStaleReservations } from './couponService';
import { couponLabel } from './couponRules';
import {
  liveSubscription, scheduledSubscription, extraSubscription, assertGatewayAllowed, snapshotForChange, snapshotAtCurrentPrices, legacySnapshot, monthlyOf, subGst,
} from './subscriptionCommon';
import { describeSnapshot, applySnapshot } from './paymentEffects';
import { stopBillingQuietly, cancelGatewaySubscriptionQuietly } from './gatewayOps';
import { runActivateScheduled } from './prepaidService';
import { repriceFromSnapshot, customerChange, carryCoupon, composeNext, splitPending, applyReprice, migrateLegacyReprice } from './repricing';
import { sendBillingAlert } from './billingAlerts';
import {
  startMonthly, verifyMandateCallback, pollMandate, setupMandate, payNowRecurring, chargeForChange, computeNextCharge, reconcileCharges, pendingSnapshotOf,
} from './recurringEngine';

type Id = string | mongoose.Types.ObjectId;
const DAY = 86_400_000;
const ACTIVE_LIKE = ['trialing', 'active'] as const;

async function partnerEnded(sub: ISubscription): Promise<void> {
  await enqueuePartnerEvent({
    eventId: `sub-ended:${sub.gatewaySubscriptionId || sub._id}`,
    workspaceId: sub.workspaceId,
    type: 'subscription.cancelled',
    data: { orgCode: String(sub.workspaceId), subscriptionId: sub.gatewaySubscriptionId || String(sub._id), status: sub.status },
  }).catch((err) => console.error('[billing] partner event failed', err));
  void dispatchWorkspace(sub.workspaceId);
}

function sameModules(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((k) => b.includes(k));
}

function snapOf(sub: ISubscription): IPriceSnapshot {
  return sub.priceSnapshot || legacySnapshot(sub);
}

/** Prepaid: the original purchase, every paid change, and what was paid in all (F11). Rows from before `purchase` existed read it from the snapshot. */
function paidSummary(sub: ISubscription) {
  const snap = sub.priceSnapshot;
  const purchase = sub.purchase || (snap ? { termMonths: snap.termMonths, grossMinor: snap.grossMinor, discountMinor: snap.discountMinor, taxableMinor: snap.taxableMinor, taxMinor: snap.taxMinor, totalMinor: snap.totalMinor } : null);
  const adjustments = (sub.adjustments || []).map((a) => ({ at: a.at, description: a.description, taxableMinor: a.taxableMinor, taxMinor: a.taxMinor, totalMinor: a.totalMinor }));
  return { purchase, adjustments, totalPaidMinor: totalPaidForTerm(purchase, adjustments) };
}

/** Total paid for a prepaid term = the original payment + every change payment. Pure. */
export function totalPaidForTerm(purchase: { totalMinor: number } | null | undefined, adjustments: { totalMinor: number }[] | null | undefined): number {
  return (purchase?.totalMinor || 0) + (adjustments || []).reduce((s, a) => s + (a.totalMinor || 0), 0);
}

// ─── catalogue, quote, current ─────────────────────────────────────────────

/** The currency to show: the locked billing currency, else what the customer picked (default: India → INR, elsewhere → USD). Never throws. */
function displayCurrency(owner: IUser, requested?: unknown): BillingCurrency {
  const want = String(requested || '').toUpperCase();
  if (owner.billingCurrency) return owner.billingCurrency;
  return (BILLING_CURRENCIES as readonly string[]).includes(want) ? want as BillingCurrency : suggestedCurrencyFor(owner);
}

export async function getCatalog(workspaceId: Id, requestedCurrency?: unknown) {
  const owner = await loadOwner(workspaceId);
  const currency = displayCurrency(owner, requestedCurrency);
  const gst = gstFor(owner, currency);
  const [catalogue, gateways, choices, trialEligible] = await Promise.all([catalogueFor(currency), eligibleGateways(currency), gatewayChoices(currency), isTrialEligible(workspaceId, owner)]);
  return {
    currency,
    currencyLocked: !!owner.billingCurrency,
    currencies: owner.billingCurrency ? [owner.billingCurrency] : [...BILLING_CURRENCIES],
    product: productName(),
    gst,
    gstNote: gst ? 'Prices exclude 18% tax, which is added at checkout.' : 'No tax applies to customers outside India (export of services).',
    pricing: 'Price per month = seats × seat price + each module you choose + your usage tier (Base is included at no cost). Prepaid = monthly price × 12, 24 or 36.',
    billingTypes: [
      { type: 'recurring', label: 'Monthly', trialDays: trialEligible ? 30 : 0, note: 'Auto-pay. The 30-day free trial includes your chosen seats and modules with Base-tier usage.' },
      { type: 'prepaid', label: 'Prepaid', terms: [...PREPAID_TERMS], note: 'Paid upfront for 1, 2 or 3 years. No trial, no auto-renew.' },
    ],
    trialEligible,
    pricingVersion: catalogue.pricingVersion,
    seat: catalogue.seat,
    tiers: catalogue.tiers,
    defaultTierCode: catalogue.defaultTierCode,
    modules: catalogue.modules,
    terms: catalogue.terms,
    gateways: gateways.map((g) => ({ ...g, methods: (PAYMENT_METHODS as any)[g.code] || null })),
    // Every provider we sell through, with whether it can be picked now (PayPal shows "Coming soon" until its keys are added).
    gatewayChoices: choices.map((g) => ({ ...g, methods: (PAYMENT_METHODS as any)[g.code] || null })),
    // Demo payments (e.g. crm.keywordsfly.com): checkout opens a dummy success / failure window instead of a gateway.
    demoPayments: demoPaymentsEnabled(),
    mandate: currency === 'INR' ? { autoDebitLimitMinor: mandateAutoDebitLimitMinor(), ceilingMultiplier: mandateCeilingMultiplier() } : null,
  };
}

export interface QuoteInputV3 {
  tierCode?: string | null;
  modules: unknown;
  seats: unknown;
  billingType: 'recurring' | 'prepaid';
  termMonths?: number;
  couponCode?: string | null;
  currency?: unknown;
}

export async function quote(workspaceId: Id, input: QuoteInputV3) {
  const owner = await loadOwner(workspaceId);
  const currency = billingCurrencyFor(owner, input.currency);
  const gst = gstFor(owner, currency);
  const r = await quotePurchase(workspaceId, { ...input, currency, gst });
  const q = r.quote;
  const seatsInUse = await seatsUsed(workspaceId);
  const out: Record<string, unknown> = {
    quote: q, lines: r.lines, modules: r.modules, seats: r.seats, seatsInUse, tierCode: r.tierCode, currency, gst, pricingVersion: q.pricingVersion, terms: await termOptions(r),
    // Checkout refuses fewer seats than people already holding one (SEATS_BELOW_TEAM_SIZE).
    seatsWarning: r.seats + FREE_OWNER_SEATS < seatsInUse ? { code: 'SEATS_BELOW_TEAM_SIZE', used: seatsInUse, seats: r.seats, needed: Math.max(0, seatsInUse - FREE_OWNER_SEATS) } : null,
  };
  // What the checkout shows next to the applied code. Monthly: the discount is on the first paid month only.
  const coupon = r.coupon;
  out.coupon = coupon && q.discountMinor > 0
    ? { code: coupon.code, description: coupon.description || couponLabel(coupon), label: couponLabel(coupon), appliesTo: coupon.appliesTo, discountMinor: q.discountMinor, oneTime: true }
    : null;
  if (input.billingType === 'recurring') {
    const trial = await isTrialEligible(workspaceId, owner);
    out.trial = trial ? { days: r.plan.trialDays || 30, modules: r.modules, seats: r.seats, usageTier: BASE_TIER } : null;
    out.firstCharge = monthlyChargeFor(q.monthlyMinor, gst, q.discountMinor);
    out.monthly = q.recurring;
  } else {
    const live = await liveSubscription(workspaceId);
    const startsAt = live && live.status === 'active' && live.currentPeriodEnd && live.currentPeriodEnd.getTime() > Date.now() ? live.currentPeriodEnd : new Date();
    out.startsAt = startsAt;
    out.endsAt = addInterval(startsAt, 'month', q.termMonths);
  }
  return out;
}

function summary(sub: ISubscription) {
  return {
    id: String(sub._id), status: sub.status, billingType: sub.billingType || 'recurring', engine: sub.engine || 'gateway',
    tierCode: sub.planCode, modules: sub.modules?.length ? sub.modules.map((k) => canonicalModuleKey(k) || k) : LIVE_MODULE_KEYS, seats: sub.seats ?? sub.priceSnapshot?.seats ?? null, termMonths: sub.termMonths,
    currency: sub.currency, amountMinor: sub.amountMinor, taxMinor: sub.taxMinor, totalMinor: sub.totalMinor,
    priceSnapshot: sub.priceSnapshot || null,
    // A monthly coupon not used yet: it comes off the next (first paid) charge.
    pendingCoupon: sub.couponPending && sub.priceSnapshot?.couponCode
      ? { code: sub.priceSnapshot.couponCode, discountMinor: sub.priceSnapshot.discountMinor || 0, appliesOn: sub.nextChargeAt || sub.trialEnd || null }
      : null,
    gateway: sub.gateway, renewalMode: sub.renewalMode, autopayNeeded: sub.mandateReauthRequired,
    mandate: sub.mandate ? { gateway: sub.mandate.gateway, method: sub.mandate.method, status: sub.mandate.status, maxAmountMinor: sub.mandate.maxAmountMinor } : null,
    // The customer's own scheduled change only — a platform reprice is shown separately and can't be cancelled by them.
    pendingChange: (() => { const pc = splitPending(sub.pendingChange as any, sub.pendingReprice as any).change as typeof sub.pendingChange; return pc ? { tierCode: pc.planCode, modules: pc.modules, seats: pc.seats ?? pc.snapshot?.seats ?? null, effectiveAt: pc.effectiveAt, reason: pc.reason, monthlyMinor: pc.snapshot?.monthlyMinor } : null; })(),
    pendingReprice: (() => {
      const r = splitPending(sub.pendingChange as any, sub.pendingReprice as any).reprice;
      if (!r || sub.billingType === 'prepaid') return null;
      const after = composeNext({ current: snapOf(sub), reprice: r, due: new Date(8.64e15 - 1e9) }).snapshot;
      return { effectiveAt: r.effectiveAt, monthlyMinor: after.monthlyMinor, totalMinor: taxFor(after.monthlyMinor, subGst(sub)).totalMinor };
    })(),
    // What was paid for a prepaid term (purchase + each paid change) — F11.
    ...(sub.billingType === 'prepaid' ? paidSummary(sub) : {}),
    pendingAutopay: !!sub.pendingMandate,
    trialEnd: sub.trialEnd, currentPeriodStart: sub.currentPeriodStart, currentPeriodEnd: sub.currentPeriodEnd,
    graceEndsAt: sub.graceEndsAt, cancelAtPeriodEnd: sub.cancelAtPeriodEnd, nextChargeAt: sub.engine === 'ours' && !sub.cancelAtPeriodEnd ? sub.nextChargeAt : undefined,
  };
}

/** GET /api/billing/current */
export async function getCurrent(workspaceId: Id) {
  const [live, scheduled] = await Promise.all([liveSubscription(workspaceId, ['trialing', 'active', 'past_due']), scheduledSubscription(workspaceId)]);
  let nextCharge = null;
  if (live?.engine === 'ours' && live.billingType === 'recurring' && !live.cancelAtPeriodEnd && live.nextChargeAt) {
    const n = computeNextCharge(live);
    nextCharge = { at: live.nextChargeAt, ...n.amounts, currency: live.currency, periodStart: n.period.start, periodEnd: n.period.end };
  }
  return {
    subscription: live ? summary(live) : null,
    scheduled: scheduled ? summary(scheduled) : null,
    nextCharge,
    expiresAt: live?.billingType === 'prepaid' ? live.currentPeriodEnd : undefined,
  };
}

// ─── start a plan ──────────────────────────────────────────────────────────

export { startMonthly as startSubscription };

/**
 * PayPal (USD) monthly: PayPal's own subscription for the current amount
 * (engine 'gateway'). One gateway plan per subscription amount.
 */
export async function startGatewayMonthly(workspaceId: Id, actor: string, ctx: { owner: IUser; gateway: GatewayCode; quote: Quote; tierCode: PlanTier; modules: ModuleKey[]; plan: IPlan; configurationId?: string }) {
  const { owner, gateway, quote: q, tierCode, modules, plan } = ctx;
  const currency = q.currency;
  const gst = q.gst;
  await Subscription.updateMany({ workspaceId, status: 'incomplete' }, { $set: { status: 'cancelled', cancelReason: 'checkout_abandoned', endedAt: new Date() } });
  const trial = plan.trialDays > 0 && await isTrialEligible(workspaceId, owner);
  const firstChargeAt = trial ? new Date(Date.now() + plan.trialDays * DAY) : undefined;
  const monthly = q.recurring || taxFor(q.monthlyMinor, gst);
  const snapshot: IPriceSnapshot = {
    currency,
    ...(q.seats ? { seats: q.seats, seatPriceMinor: q.seatPriceMinor, seatVersion: q.seatVersion } : {}),
    tierCode, tierMonthlyMinor: q.tierMonthlyMinor, tierVersion: q.tierVersion, modules: q.modules,
    monthlyMinor: q.monthlyMinor, termMonths: 1, grossMinor: q.monthlyMinor, discountMinor: 0, ...monthly,
    gst, pricingVersion: q.pricingVersion, ...(ctx.configurationId ? { configurationId: ctx.configurationId } : {}),
  };
  let sub: ISubscription;
  try {
    sub = await Subscription.create({
      workspaceId, billingType: 'recurring', engine: 'gateway', planCode: tierCode, modules, seats: q.seats, termMonths: 1, priceSnapshot: snapshot,
      interval: 'month', currency, amountMinor: monthly.taxableMinor, taxMinor: monthly.taxMinor, totalMinor: monthly.totalMinor,
      gateway, status: 'incomplete', trialEnd: firstChargeAt,
      history: [{ at: new Date(), to: 'incomplete', reason: 'checkout_started', actor }],
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new BillingError(409, 'CHECKOUT_IN_PROGRESS', 'A checkout is already in progress — try again in a moment');
    throw err;
  }
  try {
    const { gatewayPlanId, checkout, ns } = await createGatewaySubscription(sub, owner, gateway, monthly.totalMinor, firstChargeAt);
    sub.gatewaySubscriptionId = ns.id;
    sub.gatewayPlanId = gatewayPlanId;
    sub.gatewayStatus = ns.rawStatus;
    sub.checkoutUrl = ns.checkoutUrl || checkout.redirectUrl;
    await sub.save();
    return {
      subscriptionId: String(sub._id), status: sub.status, billingType: 'recurring' as const,
      trial: firstChargeAt ? { days: plan.trialDays, endsAt: firstChargeAt, modules, seats: q.seats, usageTier: BASE_TIER } : null,
      quote: q, firstCharge: { ...monthly, discountMinor: 0, currency, at: firstChargeAt || new Date() },
      mandate: null, mandateNote: null, checkoutSession: checkout,
    };
  } catch (err) {
    sub.status = 'cancelled';
    sub.cancelReason = 'checkout_failed';
    sub.endedAt = new Date();
    await sub.save().catch(() => undefined);
    throw err;
  }
}

async function createGatewaySubscription(sub: ISubscription, owner: IUser, gateway: GatewayCode, totalMinor: number, firstChargeAt?: Date): Promise<{ gatewayPlanId: string; checkout: CheckoutDescriptor; ns: NormalizedSubscription }> {
  const adapter = getAdapter(gateway);
  const ctx = resolveContext(gateway);
  const plan = { priceId: `sub_${sub._id}_${totalMinor}`, planCode: sub.planCode, planName: describeSnapshot(snapOf(sub)), interval: 'month' as BillingInterval, currency: sub.currency as BillingCurrency, chargeAmountMinor: totalMinor };
  const { gatewayPlanId } = await adapter.ensurePlan(ctx, plan);
  const { subscription: ns, checkout } = await adapter.createSubscription(ctx, {
    gatewayPlanId, plan, firstChargeAt, totalCycles: 120, customer: customerInfo(owner), reference: String(sub._id),
    returnUrl: appUrl(`/billing/return?gateway=${gateway}&subscription=${sub._id}`), maxAmountMinor: totalMinor,
  });
  return { gatewayPlanId, checkout: { ...checkout, amountMinor: totalMinor, currency: sub.currency, allowedMethods: ['paypal'] }, ns };
}

/** PayPal: set up auto-pay again (new PayPal subscription for the amount due from the next charge). */
export async function setupGatewayAutoPay(sub: ISubscription, actor: string, gateway: GatewayCode) {
  const firstChargeAt = sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd;
  if (!firstChargeAt || firstChargeAt.getTime() < Date.now() + 10 * 60_000) {
    throw new BillingError(409, 'RENEWAL_DUE', 'Your renewal is due now — use Pay now, then set up auto-pay');
  }
  const next = customerChange(sub.pendingChange)?.snapshot || snapOf(sub);
  const owner = await loadOwner(sub.workspaceId);
  const { gatewayPlanId, checkout, ns } = await createGatewaySubscription(sub, owner, gateway, next.totalMinor, firstChargeAt);
  sub.pendingMandate = { gateway, engine: 'gateway', gatewaySubscriptionId: ns.id, gatewayPlanId, firstChargeAt, createdAt: new Date() };
  await sub.save();
  await audit({ workspaceId: sub.workspaceId, actor, action: 'subscription.autopay_started', targetType: 'Subscription', targetId: String(sub._id), after: { gateway } });
  return { subscriptionId: String(sub._id), checkoutSession: checkout, firstChargeAt };
}

export { setupMandate as setupAutoPay };

/** Browser came back from authorising: our mandates first, then gateway-run subscriptions. */
export async function verifySubscription(workspaceId: Id, payload: Record<string, any>) {
  const viaMandate = await verifyMandateCallback(workspaceId, payload);
  if (viaMandate) return viaMandate;
  const gateway = String(payload.gateway || '') as GatewayCode;
  if (!['razorpay', 'cashfree', 'paypal'].includes(gateway)) throw new BillingError(400, 'GATEWAY_REQUIRED', 'gateway is required');
  const verdict = await getAdapter(gateway).verifyCheckoutCallback(resolveContext(gateway), payload);
  if (!verdict.ok) throw new BillingError(400, 'SIGNATURE_INVALID', 'Payment confirmation could not be verified');
  const ref = verdict.reference;
  let sub = ref ? await Subscription.findOne({ workspaceId, gateway, gatewaySubscriptionId: ref }) : null;
  if (!sub && ref) sub = await Subscription.findOne({ workspaceId, 'pendingMandate.gateway': gateway, 'pendingMandate.gatewaySubscriptionId': ref });
  if (!sub && payload.subscription && mongoose.Types.ObjectId.isValid(payload.subscription)) sub = await Subscription.findOne({ _id: payload.subscription, workspaceId });
  if (!sub) throw new BillingError(404, 'NOT_FOUND', 'No matching checkout found');
  await syncSubscription(sub);
  const fresh = (await Subscription.findById(sub._id))!;
  return { kind: 'subscription' as const, subscriptionId: String(fresh._id), status: fresh.status, pendingMandate: !!fresh.pendingMandate, trialEnd: fresh.trialEnd };
}

/** Poll target for the return page. */
export async function getCheckoutStatus(workspaceId: Id, id: string) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw new BillingError(400, 'INVALID_ID', 'Invalid id');
  const sub = await Subscription.findOne({ _id: id, workspaceId });
  if (sub) {
    if (sub.engine === 'ours' && (sub.mandate || sub.pendingMandate)) return pollMandate(sub);
    if (sub.status === 'incomplete' || sub.pendingMandate) await syncSubscription(sub).catch((err) => console.warn('[billing] sync failed', err.message));
    const fresh = (await Subscription.findById(id))!;
    return { kind: 'subscription', status: fresh.status, pendingMandate: !!fresh.pendingMandate, trialEnd: fresh.trialEnd, currentPeriodEnd: fresh.currentPeriodEnd };
  }
  const intent = await PaymentIntent.findOne({ _id: id, workspaceId });
  if (intent) {
    const fresh = ['created', 'pending'].includes(intent.status) ? await refreshIntent(intent).catch(() => intent) : intent;
    const bought = (fresh.purpose === 'prepaid_purchase' || fresh.purpose === 'renewal_bundle') && fresh.appliedAt ? await Subscription.findOne({ paymentIntentId: fresh._id }).select('status currentPeriodStart currentPeriodEnd') : null;
    return { kind: 'order', status: fresh.status, purpose: fresh.purpose, subscriptionStatus: bought?.status, startsAt: bought?.currentPeriodStart, endsAt: bought?.currentPeriodEnd };
  }
  throw new BillingError(404, 'NOT_FOUND', 'Not found');
}

// ─── gateway-run subscriptions (PayPal USD monthly, legacy v1) ─────────────

export async function syncSubscription(sub: ISubscription): Promise<NormalizedSubscription | null> {
  if (sub.pendingMandate && sub.pendingMandate.engine !== 'ours' && sub.pendingMandate.gatewaySubscriptionId) {
    const pm = sub.pendingMandate;
    const ns = await getAdapter(pm.gateway).fetchSubscription(resolveContext(pm.gateway), pm.gatewaySubscriptionId!);
    if (ns.status === 'authorised' || ns.status === 'active') await swapGatewayMandate(sub);
    else if (ns.status === 'cancelled' || ns.status === 'completed') { sub.pendingMandate = null; await sub.save(); }
  }
  if (!sub.gatewaySubscriptionId || sub.gateway === 'manual' || sub.engine === 'ours') return null;
  const ns = await getAdapter(sub.gateway).fetchSubscription(resolveContext(sub.gateway), sub.gatewaySubscriptionId);
  await applyRemoteState(sub, ns, 'sync');
  return ns;
}

export async function handleSubscriptionEvent(gateway: GatewayCode, event: GatewayEvent): Promise<boolean> {
  const ns = event.subscription;
  const id = ns?.id;
  let sub = id ? await Subscription.findOne({ gateway, gatewaySubscriptionId: id }) : null;
  if (!sub && id) {
    const pending = await Subscription.findOne({ 'pendingMandate.gateway': gateway, 'pendingMandate.gatewaySubscriptionId': id });
    if (pending) return handlePendingGatewayMandateEvent(pending, event);
  }
  if (!sub && event.reference && mongoose.Types.ObjectId.isValid(event.reference)) {
    const byRef = await Subscription.findById(event.reference);
    if (byRef && byRef.gateway === gateway && byRef.engine !== 'ours' && (!byRef.gatewaySubscriptionId || byRef.gatewaySubscriptionId === id)) {
      sub = byRef;
      if (id && !sub.gatewaySubscriptionId) sub.gatewaySubscriptionId = id;
    }
  }
  if (!sub) return false;

  const actor = `webhook:${gateway}`;
  switch (event.type) {
    case 'subscription.authorised':
    case 'subscription.activated':
    case 'subscription.updated':
      if (ns) await applyRemoteState(sub, ns, actor);
      return true;
    case 'subscription.charged':
      await onGatewayCharged(sub, event, actor);
      return true;
    case 'subscription.charge_failed':
      if (event.payment) await recordAttempt({ workspaceId: sub.workspaceId, gateway, payment: { ...event.payment, status: 'failed' }, purpose: 'subscription_charge', subscriptionId: sub._id, status: 'failed' });
      await onGatewayChargeFailed(sub, 'charge_failed', actor);
      return true;
    case 'subscription.halted':
      await onGatewayChargeFailed(sub, 'halted', actor);
      return true;
    case 'subscription.cancelled':
      await onGatewayCancelled(sub, actor);
      return true;
    default:
      return false;
  }
}

async function applyRemoteState(sub: ISubscription, ns: NormalizedSubscription, actor: string): Promise<void> {
  if (ns.rawStatus) sub.gatewayStatus = ns.rawStatus;
  if (sub.status === 'incomplete' && (ns.status === 'authorised' || ns.status === 'active')) {
    const now = new Date();
    if (sub.trialEnd) {
      pushHistory(sub, 'trialing', 'mandate_authorised', actor);
      sub.trialStart = now;
      await sub.save();
      const User = (await import('../../models/User')).default;
      await User.updateOne({ _id: sub.workspaceId }, { $set: { 'billing.trialUsedAt': now } });
      await notifyOwner(sub.workspaceId, 'trial-started', 'Your free trial has started',
        `Your ${describeSnapshot(snapOf(sub))} trial is active. Your first charge of ${money(sub.totalMinor, sub.currency)} will be on ${day(sub.trialEnd)} unless you cancel before then.`);
    } else {
      pushHistory(sub, 'active', 'mandate_authorised', actor);
      if (!sub.currentPeriodStart) {
        sub.currentPeriodStart = ns.currentStart || now;
        sub.currentPeriodEnd = ns.currentEnd || addInterval(sub.currentPeriodStart, sub.interval || 'month');
      }
      await sub.save();
    }
    await refreshBillingCache(sub.workspaceId);
    return;
  }
  if (ns.status === 'halted' && ACTIVE_LIKE.includes(sub.status as any)) { await onGatewayChargeFailed(sub, 'halted', actor); return; }
  if (ns.status === 'past_due' && ACTIVE_LIKE.includes(sub.status as any)) { await onGatewayChargeFailed(sub, 'charge_failed', actor); return; }
  if ((ns.status === 'cancelled' || ns.status === 'completed') && sub.status !== 'cancelled' && sub.status !== 'expired') { await onGatewayCancelled(sub, actor); return; }
  await sub.save();
}

async function onGatewayCharged(sub: ISubscription, event: GatewayEvent, actor: string): Promise<void> {
  const p = event.payment;
  if (!p?.paymentId) return;
  await finalizePayment({
    workspaceId: sub.workspaceId, gateway: sub.gateway, purpose: 'subscription_charge', subscriptionId: sub._id,
    payment: { ...p, status: 'succeeded', amountMinor: p.amountMinor ?? sub.totalMinor, currency: p.currency || sub.currency },
    ns: event.subscription, actor,
  });
}

async function onGatewayChargeFailed(sub: ISubscription, kind: 'charge_failed' | 'halted', actor: string): Promise<void> {
  if (ACTIVE_LIKE.includes(sub.status as any)) {
    const now = new Date();
    pushHistory(sub, 'past_due', kind, actor);
    sub.pastDueSince = now;
    sub.graceEndsAt = new Date(now.getTime() + graceDays() * DAY);
    sub.remindersSent = [];
    await notifyOwner(sub.workspaceId, 'payment-failed', 'Payment failed',
      `We couldn't charge ${money(sub.totalMinor, sub.currency)} for your plan. Pay by ${day(sub.graceEndsAt)} to keep full access — after that only Free features stay open.`,
      '/dashboard/billing?action=pay-now');
  }
  if (kind === 'halted') { sub.renewalMode = 'manual'; sub.mandateReauthRequired = true; }
  await sub.save();
  await refreshBillingCache(sub.workspaceId);
}

async function onGatewayCancelled(sub: ISubscription, actor: string): Promise<void> {
  if (sub.status === 'incomplete') {
    pushHistory(sub, 'cancelled', 'checkout_cancelled', actor);
    sub.endedAt = new Date();
    await sub.save();
    return;
  }
  if (sub.status === 'cancelled' || sub.status === 'expired' || sub.cancelAtPeriodEnd || sub.mandateReauthRequired) { await sub.save(); return; }
  sub.renewalMode = 'manual';
  sub.mandateReauthRequired = true;
  await sub.save();
  const due = sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd;
  await notifyOwner(sub.workspaceId, 'autopay-required', 'Auto-pay was cancelled',
    `Auto-pay for your plan was cancelled. Set it up again before ${day(due)} so your plan doesn't lapse.`, '/dashboard/billing?action=autopay');
  await refreshBillingCache(sub.workspaceId);
}

async function handlePendingGatewayMandateEvent(sub: ISubscription, event: GatewayEvent): Promise<boolean> {
  const st = event.subscription?.status;
  if (event.type === 'subscription.cancelled') { sub.pendingMandate = null; await sub.save(); return true; }
  if (event.type === 'subscription.authorised' || event.type === 'subscription.activated' || event.type === 'subscription.charged'
    || (event.type === 'subscription.updated' && (st === 'authorised' || st === 'active'))) {
    await swapGatewayMandate(sub);
    if (event.type === 'subscription.charged') {
      const fresh = (await Subscription.findById(sub._id))!;
      await onGatewayCharged(fresh, event, `webhook:${fresh.gateway}`);
    }
    return true;
  }
  return false;
}

async function swapGatewayMandate(sub: ISubscription): Promise<void> {
  const pm = sub.pendingMandate;
  if (!pm?.gatewaySubscriptionId) return;
  const old = { gateway: sub.gateway, gatewaySubscriptionId: sub.gatewaySubscriptionId };
  sub.gateway = pm.gateway;
  sub.gatewaySubscriptionId = pm.gatewaySubscriptionId;
  sub.gatewayPlanId = pm.gatewayPlanId;
  sub.renewalMode = 'auto';
  sub.mandateReauthRequired = false;
  sub.pendingMandate = null;
  sub.history.push({ at: new Date(), from: sub.status, to: sub.status, reason: `autopay_set_up:${pm.gateway}`, actor: 'system' } as any);
  await sub.save();
  if (old.gatewaySubscriptionId && old.gatewaySubscriptionId !== pm.gatewaySubscriptionId) await cancelGatewaySubscriptionQuietly(old, 'replaced by new mandate');
  await refreshBillingCache(sub.workspaceId);
}

// ─── pay now ───────────────────────────────────────────────────────────────

export async function payNow(workspaceId: Id, actor: string, input: { gateway?: string }, extraId?: string) {
  const sub = extraId ? await extraSubscription(workspaceId, extraId) : await liveSubscription(workspaceId, ['past_due', 'active', 'trialing']);
  if (!sub) throw new BillingError(409, 'NOTHING_DUE', 'Nothing is due right now');
  if (sub.gateway === 'manual') throw new BillingError(409, 'MANUAL_BILLING', 'This workspace is billed manually — contact support');
  if (sub.billingType === 'prepaid') throw new BillingError(409, 'RENEW_PREPAID', 'Renew your prepaid plan by choosing a term (POST /api/billing/orders)');
  const currency = sub.currency as BillingCurrency;
  const now = Date.now();
  const due = sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd;
  if (sub.status !== 'past_due' && !(sub.mandateReauthRequired && due && due.getTime() - now <= 7 * DAY)) throw new BillingError(409, 'NOTHING_DUE', 'Nothing is due right now');
  const requested = input.gateway || (GATEWAY_CURRENCIES[sub.gateway].includes(currency) ? sub.gateway : '');
  const options = await eligibleGateways(currency);
  const gateway = (options.find((o) => o.code === requested) || options[0])?.code;
  if (!gateway) throw new BillingError(503, 'NO_GATEWAY', 'Payments are temporarily unavailable — please try again shortly');

  if (sub.engine === 'ours') return payNowRecurring(sub, actor, gateway);

  // Gateway-run subscription: pay the period, the old mandate is cancelled on success.
  const periodStart = due || new Date();
  const periodEnd = addInterval(periodStart, sub.interval || 'month');
  await PaymentIntent.updateMany({ workspaceId, subscriptionId: sub._id, purpose: 'renewal_paynow', status: { $in: ['created', 'pending'] } }, { $set: { status: 'cancelled' } });
  const { intent, checkout } = await startOrder({
    workspaceId, purpose: 'renewal_paynow', gateway, currency, amountMinor: sub.amountMinor, taxMinor: sub.taxMinor, subscriptionId: sub._id,
    description: `${productName()} ${sub.planCode} plan — ${day(periodStart)} to ${day(periodEnd)}`,
    metadata: { subscriptionId: String(sub._id), planCode: sub.planCode, periodStart, periodEnd },
  });
  await audit({ workspaceId, actor, action: 'subscription.pay_now_started', targetType: 'PaymentIntent', targetId: String(intent._id) });
  return { intentId: String(intent._id), checkoutSession: checkout, amount: { taxableMinor: sub.amountMinor, taxMinor: sub.taxMinor, totalMinor: sub.amountMinor + sub.taxMinor, currency }, periodStart, periodEnd };
}

// ─── plan / module changes ─────────────────────────────────────────────────

async function changeContext(workspaceId: Id) {
  const sub = await liveSubscription(workspaceId, ['trialing', 'active']);
  if (!sub) {
    const pastDue = await liveSubscription(workspaceId, ['past_due']);
    throw pastDue
      ? new BillingError(409, 'PAYMENT_DUE', 'Pay the amount due before changing plan')
      : new BillingError(409, 'NO_ACTIVE_PLAN', 'Choose a plan first');
  }
  if (sub.gateway === 'manual') throw new BillingError(409, 'MANUAL_BILLING', 'This workspace is billed manually — contact support to change plan');
  if (sub.engine !== 'ours' && sub.interval === 'year') throw new BillingError(409, 'ANNUAL_LEGACY', 'Annual plans change at renewal — choose a prepaid term then');
  return sub;
}

/** Seats a v2 subscription moves to on pricing v3: what its tier included, else the people holding a seat now. */
async function v2SeatsFor(sub: ISubscription): Promise<number> {
  if (sub.seats) return sub.seats;
  const used = await seatsUsed(sub.workspaceId);
  const tierSeats = (await getPlans()).get(sub.planCode)?.limits?.seats;
  // v2 limits counted the owner, and so do the seats bought now.
  const total = typeof tierSeats === 'number' && tierSeats > 0 ? Math.max(tierSeats, used) : used;
  return Math.max(1, total - FREE_OWNER_SEATS);
}

export async function previewChange(workspaceId: Id, input: { tierCode?: string | null; modules: unknown; seats?: unknown }) {
  const sub = await changeContext(workspaceId);
  const current = snapOf(sub);
  const target = await snapshotForChange(current, input, { v2Seats: current.seats ? undefined : await v2SeatsFor(sub) });
  // A monthly coupon not used yet stays with the plan — as its TERMS, so a percent coupon is worked out on the new plan (F06).
  const targetWithCoupon = sub.couponPending ? carryCoupon(current, target) : target;
  Object.assign(target, targetWithCoupon);
  const currentModules = (sub.modules?.length ? sub.modules : LIVE_MODULE_KEYS).map((k) => canonicalModuleKey(k) || k);
  const targetModules = target.modules.map((m) => m.key);
  const plans = await getPlans();
  const rank = (code: string) => plans.get(code)?.sortOrder ?? 0;
  const lowerTier = rank(target.tierCode) < rank(sub.planCode);
  const currentSeats = sub.seats ?? current.seats;
  const prepaid = sub.billingType === 'prepaid';
  const trialing = sub.status === 'trialing';

  if (target.tierCode === sub.planCode && sameModules(currentModules, targetModules) && (target.seats ?? null) === (currentSeats ?? null)) {
    return { kind: 'same' as const, effective: 'now' as const, effectiveAt: new Date(), charge: null, blockers: [], current, target, needsAutopay: false };
  }
  // F14: only what the customer GAINS is charged now; a removal earns no credit and applies at the next charge / renewal.
  const split = trialing ? { immediate: target, deferred: null, hasAdditions: target.monthlyMinor > current.monthlyMinor, hasRemovals: false } : splitChange(current, target, rank);
  const immediate = split.immediate;
  const increase = immediate.monthlyMinor > current.monthlyMinor;
  // Downgrade blockers: fewer seats than people holding one, or a lower tier's quotas.
  const targetLimits = plans.get(target.tierCode)!.limits as PlanLimitsDoc;
  const blockers = lowerTier ? await checkFits(workspaceId, { ...targetLimits, seats: target.seats ? target.seats + FREE_OWNER_SEATS : (targetLimits.seats ?? null) }) : [];
  if (!lowerTier && target.seats && (currentSeats === undefined || target.seats < currentSeats)) {
    const used = await seatsUsed(workspaceId);
    if (used > target.seats + FREE_OWNER_SEATS) blockers.push({ limit: 'seats', label: 'Team seats (you included)', used, allowed: target.seats + FREE_OWNER_SEATS });
  }
  const removed = currentModules.filter((k) => !targetModules.includes(k));

  let effective: 'now' | 'next_charge' | 'renewal' = 'now';
  let effectiveAt: Date | undefined = new Date();
  let charge: { taxableMinor: number; taxMinor: number; totalMinor: number; currency: string } | null = null;
  if (!trialing) {
    if (increase) {
      const start = sub.currentPeriodStart || new Date();
      const end = sub.currentPeriodEnd || new Date();
      const term = prepaid ? (sub.termMonths || 12) : 1;
      let taxable = proratedIncrease(current.monthlyMinor, immediate.monthlyMinor, term, remainingFraction(start, end, new Date()));
      taxable = taxable > 0 ? Math.max(MIN_CHARGE_MINOR, roundToMajor(taxable)) : 0;
      if (taxable > 0) charge = { ...taxFor(taxable, subGst(sub)), currency: sub.currency };
    } else {
      effective = prepaid ? 'renewal' : 'next_charge';
      effectiveAt = sub.currentPeriodEnd;
    }
  }
  const mandateMax = sub.engine === 'ours' ? sub.mandate?.maxAmountMinor : undefined;
  // The mandate ceiling is checked against the new plan AFTER any pending reprice, because that is what will be charged (F01).
  const reprice = splitPending(sub.pendingChange as any, sub.pendingReprice as any).reprice;
  const targetAfterReprice = reprice ? applyReprice(target, reprice) : target;
  const needsAutopay = !prepaid && ((!!mandateMax && Math.max(target.totalMinor, immediate.totalMinor, taxFor(targetAfterReprice.monthlyMinor, subGst(sub)).totalMinor) > mandateMax) || (sub.engine !== 'ours' && !!sub.gatewaySubscriptionId));
  return {
    kind: increase ? 'upgrade' as const : 'downgrade' as const,
    effective, effectiveAt, charge, blockers, removedModules: removed,
    current, target, immediate, deferred: split.deferred, needsAutopay,
    note: split.deferred && increase && !trialing ? `What you added starts now. What you removed stays until ${day(sub.currentPeriodEnd)} and is not credited.` : undefined,
  };
}

export async function changePlan(workspaceId: Id, actor: string, input: { tierCode?: string | null; modules: unknown; seats?: unknown; gateway?: string }) {
  const preview = await previewChange(workspaceId, input);
  if (preview.kind === 'same') throw new BillingError(422, 'NO_CHANGE', 'You are already on this plan');
  if (preview.blockers.length) throw new BillingError(422, 'DOWNGRADE_BLOCKED', 'Reduce your usage to fit the new plan first', { blockers: preview.blockers });
  const sub = await changeContext(workspaceId);
  migrateLegacyReprice(sub); // keep a reprice stored the old way out of the customer's slot (F01)
  const target = preview.target as IPriceSnapshot;

  const now = (preview as any).immediate as IPriceSnapshot;
  const deferred = (preview as any).deferred as IPriceSnapshot | null;
  // Applied now with nothing to pay: trial, or an increase too small to charge.
  if (preview.effective === 'now' && !preview.charge) {
    applySnapshot(sub, sub.billingType === 'prepaid' && sub.priceSnapshot ? { ...now, termMonths: sub.priceSnapshot.termMonths, grossMinor: sub.priceSnapshot.grossMinor, discountMinor: sub.priceSnapshot.discountMinor, taxableMinor: sub.priceSnapshot.taxableMinor, taxMinor: sub.priceSnapshot.taxMinor, totalMinor: sub.priceSnapshot.totalMinor } : now);
    sub.pendingChange = deferred ? { planCode: deferred.tierCode, modules: deferred.modules.map((m) => m.key), seats: deferred.seats, snapshot: deferred, reason: 'downgrade', effectiveAt: sub.currentPeriodEnd! } as any : null;
    if (preview.needsAutopay) { sub.mandateReauthRequired = true; if (sub.engine !== 'ours') sub.renewalMode = 'manual'; }
    sub.history.push({ at: new Date(), from: sub.status, to: sub.status, reason: sub.status === 'trialing' ? 'trial_plan_change' : 'plan_change', actor } as any);
    await sub.save();
    await audit({ workspaceId, actor, action: 'subscription.plan_changed', targetType: 'Subscription', targetId: String(sub._id), after: { tierCode: target.tierCode, modules: target.modules.map((m) => m.key), seats: target.seats } });
    await refreshBillingCache(workspaceId);
    if (preview.needsAutopay) {
      await notifyOwner(workspaceId, 'autopay-required', 'Authorise auto-pay for your new plan',
        `Your new plan costs more than your current auto-pay limit. Authorise auto-pay again before ${day(sub.nextChargeAt || sub.currentPeriodEnd || sub.trialEnd)}.`, '/dashboard/billing?action=autopay');
    }
    return { applied: true, needsAutopay: preview.needsAutopay, subscription: summary(sub) };
  }

  // Increase on a paid period: pay the prorated difference now; the change opens when it lands.
  if (preview.effective === 'now' && preview.charge) {
    const gateway = input.gateway ? await assertGatewayAllowed(sub.currency as BillingCurrency, input.gateway) : undefined;
    const res = await chargeForChange(sub, {
      amounts: preview.charge, snapshotAfter: now, deferredAfter: deferred, gateway, actor,
      description: `${productName()} — change to ${describeSnapshot(target)} (prorated to ${day(sub.currentPeriodEnd)})`,
    });
    return { applied: false, pending: true, ...res, amount: preview.charge, needsAutopay: preview.needsAutopay };
  }

  // Decrease: from the next charge (monthly) or the next renewal (prepaid). No refund.
  sub.pendingChange = {
    planCode: target.tierCode, modules: target.modules.map((m) => m.key), seats: target.seats, snapshot: target,
    reason: preview.kind === 'downgrade' ? 'downgrade' : 'module_change', effectiveAt: sub.currentPeriodEnd!,
  };
  const gatewayRun = sub.billingType !== 'prepaid' && sub.engine !== 'ours' && !!sub.gatewaySubscriptionId;
  if (preview.needsAutopay && sub.engine !== 'ours') { sub.mandateReauthRequired = true; sub.renewalMode = 'manual'; }
  await sub.save();
  // F03: a gateway-run plan (PayPal) keeps billing its fixed old amount, so stop it at the cycle end and ask for auto-pay at the new amount.
  if (gatewayRun) await stopGatewayAtCycleEnd(sub, 'downgrade scheduled', 'autopay-required',
    `Your plan changes on ${day(sub.currentPeriodEnd)}. Authorise auto-pay again at the new amount of ${money(target.totalMinor, sub.currency)} so renewals stay automatic.`);
  await audit({ workspaceId, actor, action: 'subscription.change_scheduled', targetType: 'Subscription', targetId: String(sub._id), after: { tierCode: target.tierCode, modules: target.modules.map((m) => m.key), seats: target.seats, effectiveAt: sub.currentPeriodEnd } });
  await notifyOwner(workspaceId, 'plan-change-scheduled', 'Plan change scheduled',
    sub.billingType === 'prepaid'
      ? `Your ${describeSnapshot(target)} will be used when you renew on ${day(sub.currentPeriodEnd)}.`
      : `From ${day(sub.currentPeriodEnd)} your plan will be the ${describeSnapshot(target)} at ${money(target.totalMinor, sub.currency)} a month.`);
  await refreshBillingCache(workspaceId);
  return { scheduled: true, effectiveAt: sub.currentPeriodEnd, needsAutopay: preview.needsAutopay, subscription: summary(sub) };
}

export async function cancelScheduledChange(workspaceId: Id, actor: string) {
  const sub = await liveSubscription(workspaceId, ['trialing', 'active']);
  // Only the customer's OWN scheduled change can be cancelled here; a platform reprice stays (F01).
  const prev = sub ? customerChange(sub.pendingChange) : null;
  if (!sub || !prev) throw new BillingError(404, 'NO_SCHEDULED_CHANGE', 'No plan change is scheduled');
  sub.pendingChange = null;
  const gatewayRun = sub.billingType !== 'prepaid' && sub.engine !== 'ours' && !!sub.gatewaySubscriptionId;
  await sub.save();
  // F03: the PayPal subscription was stopped when the downgrade was scheduled — authorise it again at the current amount.
  if (gatewayRun) await stopGatewayAtCycleEnd(sub, 'change cancelled', 'autopay-required',
    `Your plan change was cancelled, so you stay on ${money(sub.totalMinor, sub.currency)} a month. Authorise auto-pay again at this amount before ${day(sub.currentPeriodEnd)} so renewals stay automatic.`);
  await audit({ workspaceId, actor, action: 'subscription.change_cancelled', targetType: 'Subscription', targetId: String(sub._id), before: prev });
  await refreshBillingCache(workspaceId);
  return { ok: true };
}

/**
 * Gateway-run plan (PayPal): stop the gateway subscription at the end of the cycle, require new auto-pay, tell the owner.
 * A failed cancellation is an ALERT to the SuperAdmin (the old amount would keep being charged), not a silent log.
 */
async function stopGatewayAtCycleEnd(sub: ISubscription, why: string, event: string, message: string): Promise<void> {
  if (sub.gatewaySubscriptionId) {
    const status = await cancelGatewaySubscriptionQuietly(sub, why, true);
    if (status === undefined) {
      await sendBillingAlert('Could not stop a gateway subscription',
        `Subscription ${sub._id} (${sub.gateway} ${sub.gatewaySubscriptionId}, workspace ${sub.workspaceId}): "${why}" — the gateway cancellation failed, so the gateway may keep charging the old amount. Cancel it by hand.`);
    } else sub.gatewayStatus = status;
  }
  sub.renewalMode = 'manual';
  sub.mandateReauthRequired = true;
  await sub.save();
  await notifyOwner(sub.workspaceId, event, 'Authorise auto-pay at the new amount', message, '/dashboard/billing?action=autopay');
  await refreshBillingCache(sub.workspaceId);
}

// ─── cancel / reactivate ───────────────────────────────────────────────────

export async function cancelSubscription(workspaceId: Id, actor: string, reason?: string, extraId?: string) {
  // An extra monthly purchase is cancelled by its own id; everything below then works on that purchase only.
  const sub = extraId ? await extraSubscription(workspaceId, extraId) : await liveSubscription(workspaceId);
  if (extraId && !sub) throw new BillingError(404, 'NO_SUCH_PURCHASE', 'That purchase was not found');
  if (!sub) {
    const scheduled = await scheduledSubscription(workspaceId);
    if (scheduled) return cancelScheduled(scheduled, actor, reason);
    throw new BillingError(404, 'NO_ACTIVE_PLAN', 'No active plan to cancel');
  }
  if (sub.gateway === 'manual') throw new BillingError(409, 'MANUAL_BILLING', 'This workspace is billed manually — contact support');
  if (sub.billingType === 'prepaid') {
    const scheduled = await scheduledSubscription(workspaceId);
    if (scheduled?.billingType === 'recurring') return cancelScheduled(scheduled, actor, reason);
    throw new BillingError(409, 'PREPAID_NO_RENEWAL', `Prepaid plans don’t renew automatically — yours ends on ${day(sub.currentPeriodEnd)}.`);
  }

  if (sub.status === 'past_due') {
    pushHistory(sub, 'cancelled', 'owner_cancelled_past_due', actor);
    sub.cancelledAt = new Date();
    sub.cancelReason = reason;
    sub.endedAt = new Date();
    sub.nextChargeAt = undefined;
    await sub.save();
    await stopBillingQuietly(sub, 'cancelled while past due');
    await releaseCoupon(sub.couponPending ? sub.couponRedemptionId : undefined, 'plan_cancelled');
    if (!sub.isExtra) await partnerEnded(sub);
    await refreshBillingCache(workspaceId);
    return { ok: true, endsAt: new Date(), message: sub.isExtra ? 'This purchase has ended. Your main plan is unchanged.' : 'Your plan has ended. Only Free features are available now.' };
  }
  const endsAt = sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd;
  if (sub.cancelAtPeriodEnd) return { ok: true, endsAt, message: 'Your plan is already set to end.' };

  let inFlight = false;
  if (sub.engine === 'ours') {
    // Our engine: no more charges are raised; the mandate is revoked when the period ends.
    if (sub.chargeIntentId) inFlight = !!(await PaymentIntent.exists({ _id: sub.chargeIntentId, status: { $in: ['created', 'pending'] } }));
  } else {
    // Gateway-run: stop the gateway subscription (trial: now, so day 31 never charges).
    const st = await cancelGatewaySubscriptionQuietly(sub, 'owner cancelled', sub.status === 'active');
    if (st) sub.gatewayStatus = st;
  }
  sub.cancelAtPeriodEnd = true;
  sub.cancelledAt = new Date();
  sub.cancelReason = reason;
  sub.pendingChange = null;
  sub.pendingMandate = null;
  sub.history.push({ at: new Date(), from: sub.status, to: sub.status, reason: 'cancel_at_period_end', actor } as any);
  await sub.save();
  await audit({ workspaceId, actor, action: 'subscription.cancelled', targetType: 'Subscription', targetId: String(sub._id), note: reason });
  await notifyOwner(workspaceId, 'plan-cancelled', sub.isExtra ? 'Your extra seats and modules will end' : 'Your plan will end',
    sub.isExtra ? `These extra seats and modules stay active until ${day(endsAt)} and won’t be charged again. Your main plan is unchanged.` : `Your plan stays active until ${day(endsAt)}${sub.status === 'trialing' && !inFlight ? ' and you won’t be charged' : ''}.${inFlight ? ' A payment already sent to your bank will be refunded if it goes through.' : ''} After that only Free features stay open — your data is kept.`);
  await refreshBillingCache(workspaceId);
  return {
    ok: true, endsAt,
    message: sub.isExtra ? `This purchase will end on ${day(endsAt)}. Your main plan is unchanged.` : `Your plan will end on ${day(endsAt)}.`,
    note: inFlight ? 'A payment for the next period had already been sent to your bank. If it still goes through, it will be refunded.' : undefined,
  };
}

async function cancelScheduled(sub: ISubscription, actor: string, reason?: string) {
  pushHistory(sub, 'cancelled', 'scheduled_cancelled', actor);
  sub.cancelReason = reason;
  sub.endedAt = new Date();
  await sub.save();
  await stopBillingQuietly(sub, 'scheduled plan cancelled');
  await releaseCoupon(sub.couponRedemptionId, 'plan_cancelled');
  await audit({ workspaceId: sub.workspaceId, actor, action: 'subscription.scheduled_cancelled', targetType: 'Subscription', targetId: String(sub._id), note: reason });
  await refreshBillingCache(sub.workspaceId);
  return { ok: true, endsAt: new Date(), message: 'The plan that was booked to start later has been cancelled.' };
}

export async function reactivateSubscription(workspaceId: Id, actor: string, extraId?: string) {
  const sub = extraId ? await extraSubscription(workspaceId, extraId) : await liveSubscription(workspaceId, ['trialing', 'active']);
  if (!sub?.cancelAtPeriodEnd) throw new BillingError(409, 'NOT_CANCELLED', 'Your plan is not set to end');
  if (sub.cancelReason === 'switched_to_prepaid') throw new BillingError(409, 'SWITCHED_TO_PREPAID', 'This plan ends because you bought a prepaid term');
  sub.cancelAtPeriodEnd = false;
  sub.cancelledAt = undefined;
  sub.cancelReason = undefined;
  let needsAutopay = true;
  if (sub.engine === 'ours' && sub.mandate?.status === 'active') {
    // The mandate is still there (it is only revoked at period end), so charges simply resume.
    needsAutopay = false;
    sub.renewalMode = 'auto';
    sub.noticeSentFor = undefined;
  } else {
    sub.renewalMode = 'manual';
    sub.mandateReauthRequired = true;
  }
  sub.history.push({ at: new Date(), from: sub.status, to: sub.status, reason: 'reactivated', actor } as any);
  await sub.save();
  await audit({ workspaceId, actor, action: 'subscription.reactivated', targetType: 'Subscription', targetId: String(sub._id) });
  await refreshBillingCache(workspaceId);
  return { ok: true, needsAutopay };
}

// ─── jobs (src/jobs/billingJobs.ts) ────────────────────────────────────────

async function each<T>(items: T[], fn: (t: T) => Promise<void>, label: string): Promise<number> {
  let n = 0;
  for (const it of items) {
    try { await fn(it); n++; } catch (err) { console.error(`[billingJobs] ${label} failed`, err); }
  }
  return n;
}

/** Cancelled-at-period-end subscriptions whose time is up → cancelled (Free, or the scheduled plan takes over). */
export async function runPeriodEnd(now = new Date()): Promise<number> {
  const n = await endCancelledPeriods(now);
  // A plan booked to follow (prepaid after monthly …) takes over without a gap.
  return n + await runActivateScheduled(now);
}

async function endCancelledPeriods(now: Date): Promise<number> {
  const due = await Subscription.find({
    cancelAtPeriodEnd: true,
    $or: [{ status: 'trialing', trialEnd: { $lte: now } }, { status: 'active', currentPeriodEnd: { $lte: now } }],
  }).limit(500);
  return each(due, async (sub) => {
    pushHistory(sub, 'cancelled', 'period_ended_after_cancel', 'system');
    sub.endedAt = now;
    sub.nextChargeAt = undefined;
    await sub.save();
    await stopBillingQuietly(sub, 'period ended after cancel');
    if (sub.couponPending) await releaseCoupon(sub.couponRedemptionId, 'plan_cancelled');
    await partnerEnded(sub);
    if (!(await Subscription.exists({ workspaceId: sub.workspaceId, status: 'scheduled' }))) {
      await notifyOwner(sub.workspaceId, 'plan-ended', 'Your plan has ended', 'Your workspace is now on Free. Your data is kept — choose a plan any time to unlock everything again.');
    }
    await refreshBillingCache(sub.workspaceId);
  }, 'periodEnd');
}

/** "Your first charge is coming" notices (the pre-debit notice follows from the charge scheduler). */
export async function runTrialEndingNotices(now = new Date()): Promise<number> {
  const soon = new Date(now.getTime() + TRIAL_ENDING_NOTICE_DAYS * DAY);
  const subs = await Subscription.find({ status: 'trialing', cancelAtPeriodEnd: false, cardlessTrial: { $ne: true }, trialNoticeSentAt: { $exists: false }, trialEnd: { $lte: soon, $gt: now } }).limit(500);
  return each(subs, async (sub) => {
    const first = sub.engine === 'ours' ? computeNextCharge(sub).amounts.totalMinor : sub.totalMinor;
    const msg = sub.mandateReauthRequired || sub.renewalMode === 'manual'
      ? `Your trial ends on ${day(sub.trialEnd)}. Auto-pay isn't set up — set it up to keep your plan after the trial.`
      : `Your trial ends on ${day(sub.trialEnd)}. Your first charge of ${money(first, sub.currency)} will be taken automatically. Cancel before then if you don't want to continue.`;
    await notifyOwner(sub.workspaceId, 'trial-ending', 'Your trial ends soon', msg);
    sub.trialNoticeSentAt = now;
    await sub.save();
  }, 'trialEnding');
}

/**
 * Charges that should have happened but didn't → past due.
 *   gateway-run: re-read the gateway a day after the due date.
 *   our engine:  the due date passed by a day with no charge possible (no
 *                usable mandate, over its limit) — the scheduler couldn't run it.
 */
export async function runRenewalWatchdog(now = new Date()): Promise<number> {
  const overdue = await Subscription.find({
    cancelAtPeriodEnd: false,
    billingType: { $ne: 'prepaid' },
    cardlessTrial: { $ne: true }, // a card-less trial has nothing to collect: runCardlessTrialExpiry ends it
    $or: [{ status: 'trialing', trialEnd: { $lte: new Date(now.getTime() - DAY) } }, { status: 'active', currentPeriodEnd: { $lte: new Date(now.getTime() - DAY) } }],
  }).limit(500);
  return each(overdue, async (sub) => {
    if (sub.gateway === 'manual') { await markPastDue(sub, 'watchdog'); return; }
    if (sub.engine === 'ours') {
      const charge = sub.chargeIntentId ? await PaymentIntent.findById(sub.chargeIntentId).select('status') : null;
      if (charge && ['created', 'pending'].includes(charge.status)) return; // still collecting
      // The charge landed in review (amount mismatch, coupon exhausted …): the period isn't paid, so the plan is past due.
      if (charge?.status === 'needs_review') { await markPastDue(sub, 'watchdog_charge_in_review'); return; }
      const usable = sub.mandate?.status === 'active' && !sub.mandateReauthRequired;
      if (!usable) await markPastDue(sub, 'watchdog_no_mandate');
      return;
    }
    if (sub.renewalMode === 'auto') {
      let ns: NormalizedSubscription | null = null;
      try { ns = await syncSubscription(sub); } catch (err) { console.warn('[billingJobs] watchdog sync failed', (err as Error).message); }
      const fresh = (await Subscription.findById(sub._id))!;
      if (ns && typeof ns.paidCount === 'number' && ns.paidCount > fresh.paidCount) {
        console.error(`[billingJobs] ${fresh.gateway} reports ${ns.paidCount} charges for subscription ${fresh._id}, we recorded ${fresh.paidCount} — replay the missing webhook`);
        await audit({ workspaceId: fresh.workspaceId, actor: 'watchdog', action: 'subscription.missing_charge', targetType: 'Subscription', targetId: String(fresh._id), after: { gatewayPaidCount: ns.paidCount, ourPaidCount: fresh.paidCount } });
        return;
      }
      const freshDue = fresh.status === 'trialing' ? fresh.trialEnd : fresh.currentPeriodEnd;
      if (ACTIVE_LIKE.includes(fresh.status as any) && freshDue && freshDue.getTime() <= now.getTime()) await markPastDue(fresh, 'watchdog');
      return;
    }
    await markPastDue(sub, 'watchdog');
  }, 'watchdog');
}

async function markPastDue(sub: ISubscription, actor: string): Promise<void> {
  if (!ACTIVE_LIKE.includes(sub.status as any)) return;
  const now = new Date();
  pushHistory(sub, 'past_due', 'renewal_missed', actor);
  sub.pastDueSince = now;
  sub.graceEndsAt = new Date(now.getTime() + graceDays() * DAY);
  sub.remindersSent = [];
  await sub.save();
  await notifyOwner(sub.workspaceId, 'payment-failed', 'Payment due',
    `We couldn't collect your plan payment. Pay by ${day(sub.graceEndsAt)} to keep full access — after that only Free features stay open. Your data is safe.`,
    '/dashboard/billing?action=pay-now');
  await refreshBillingCache(sub.workspaceId);
}

/** Reminders during grace, then expiry: paid modules blocked, data kept. */
export async function runDunning(now = new Date()): Promise<number> {
  const subs = await Subscription.find({ status: 'past_due' }).limit(1000);
  return each(subs, async (sub) => {
    if (sub.graceEndsAt && sub.graceEndsAt.getTime() <= now.getTime()) {
      if (sub.engine === 'ours' && sub.chargeIntentId && await PaymentIntent.exists({ _id: sub.chargeIntentId, status: { $in: ['created', 'pending'] } })) return; // a retry is still being collected
      pushHistory(sub, 'expired', 'grace_period_over', 'system');
      sub.endedAt = now;
      sub.nextChargeAt = undefined;
      await sub.save();
      await stopBillingQuietly(sub, 'grace over');
      await partnerEnded(sub);
      await notifyOwner(sub.workspaceId, 'plan-expired', 'Your plan has expired',
        'We didn’t receive payment, so paid modules are locked and only Free features stay open. Your data is safe — pay any time to unlock everything again.',
        '/dashboard/billing?action=choose-plan');
      await refreshBillingCache(sub.workspaceId);
      return;
    }
    const since = sub.pastDueSince || sub.updatedAt;
    const days = Math.floor((now.getTime() - since.getTime()) / DAY);
    const dueReminder = DUNNING_REMINDER_DAYS.filter((d) => d <= days && !sub.remindersSent.includes(d)).pop();
    if (dueReminder === undefined) return;
    const prepaid = sub.billingType === 'prepaid';
    await notifyOwner(sub.workspaceId, 'payment-reminder', prepaid ? 'Renew your plan' : 'Payment still due',
      prepaid
        ? `Your prepaid plan has ended. Renew by ${day(sub.graceEndsAt)} to keep your paid modules — your data is safe either way.`
        : `Your plan payment is still due${sub.engine === 'ours' && sub.nextChargeAt ? ` — we'll try again on ${day(sub.nextChargeAt)}` : ''}. Pay by ${day(sub.graceEndsAt)} to avoid losing access to paid modules.`,
      prepaid ? '/dashboard/billing?action=renew' : '/dashboard/billing?action=pay-now');
    sub.remindersSent = [...new Set([...sub.remindersSent, ...DUNNING_REMINDER_DAYS.filter((d) => d <= days)])];
    await sub.save();
  }, 'dunning');
}

/** Missed webhooks: re-read stuck checkouts, orders, charges and mandates from the gateway. */
export async function runReconcile(now = new Date()): Promise<number> {
  let n = 0;
  const intents = await PaymentIntent.find({
    purpose: { $nin: ['recurring_charge'] },
    status: { $in: ['created', 'pending'] },
    createdAt: { $lte: new Date(now.getTime() - 15 * 60_000), $gte: new Date(now.getTime() - 48 * 3600_000) },
  }).limit(200);
  n += await each(intents, async (i) => { await refreshIntent(i); }, 'reconcile intent');
  n += await reconcileCharges(now);
  const expiredOrders = await PaymentIntent.find({ purpose: { $ne: 'recurring_charge' }, status: { $in: ['created', 'pending'] }, expiresAt: { $lte: now } }).select('metadata');
  for (const o of expiredOrders) await releaseCoupon(o.metadata?.couponRedemptionId, 'order_expired');
  const expired = await PaymentIntent.updateMany({ purpose: { $ne: 'recurring_charge' }, status: { $in: ['created', 'pending'] }, expiresAt: { $lte: now } }, { $set: { status: 'expired' } });
  n += expired.modifiedCount;

  // Captured but never applied (no-transaction mode crash) — finish it.
  const BillingPayment = (await import('../../models/BillingPayment')).default;
  const unapplied = await BillingPayment.find({ status: 'captured', appliedAt: { $exists: false }, needsReview: { $ne: true }, legacy: { $ne: true }, updatedAt: { $lte: new Date(now.getTime() - 10 * 60_000) } }).limit(50);
  n += await each(unapplied, async (pay) => {
    const intent = pay.paymentIntentId ? await PaymentIntent.findById(pay.paymentIntentId) : null;
    await finalizePayment({
      workspaceId: pay.workspaceId, gateway: pay.gateway, intent, subscriptionId: pay.subscriptionId, purpose: pay.purpose, actor: 'reconcile', skipAmountCheck: true,
      payment: { paymentId: pay.gatewayPaymentId, orderId: pay.gatewayOrderId, status: 'succeeded', amountMinor: pay.amountMinor, currency: pay.currency, paidAt: pay.paidAt, method: pay.method },
    });
  }, 'reconcile unapplied payment');

  const stuck = await Subscription.find({
    $or: [
      { status: { $in: ['incomplete', 'scheduled'] }, createdAt: { $lte: new Date(now.getTime() - 10 * 60_000), $gte: new Date(now.getTime() - 7 * DAY) } },
      { 'pendingMandate.createdAt': { $lte: new Date(now.getTime() - 10 * 60_000) } },
    ],
  }).limit(200);
  n += await each(stuck, async (s) => {
    if (s.pendingMandate && s.pendingMandate.createdAt.getTime() < now.getTime() - 7 * DAY) { s.pendingMandate = null; await s.save(); return; }
    if (s.engine === 'ours' && (s.mandate?.status === 'pending' || s.pendingMandate)) {
      await pollMandate(s);
      return;
    }
    if (s.engine !== 'ours' && (s.gatewaySubscriptionId || s.pendingMandate)) await syncSubscription(s);
  }, 'reconcile subscription');

  // Checkouts nobody finished: incomplete for 48 h (eNACH mandates get 7 days to confirm).
  const abandoned = await Subscription.find({
    status: 'incomplete',
    $or: [
      { createdAt: { $lte: new Date(now.getTime() - 48 * 3600_000) }, 'mandate.method': { $nin: ['emandate', 'enach'] } },
      { createdAt: { $lte: new Date(now.getTime() - 7 * DAY) } },
    ],
  }).select('_id couponRedemptionId');
  for (const a of abandoned) await releaseCoupon(a.couponRedemptionId, 'checkout_abandoned');
  const ab = await Subscription.updateMany({ _id: { $in: abandoned.map((a) => a._id) } }, { $set: { status: 'cancelled', cancelReason: 'checkout_abandoned', endedAt: now } });
  n += ab.modifiedCount;
  n += await releaseStaleReservations(now);
  return n;
}

// ─── superadmin ────────────────────────────────────────────────────────────

export type OverrideAction = 'extend_trial' | 'extend_grace' | 'set_plan' | 'set_limits' | 'end_now';

export async function superadminOverride(workspaceId: Id, actor: string, body: {
  action: OverrideAction; days?: number; planCode?: string; modules?: unknown; seats?: number; force?: boolean; billingType?: 'recurring' | 'prepaid'; interval?: BillingInterval; amountMinor?: number;
  periodEnd?: string; customLimits?: Partial<PlanLimitsDoc> | null; note?: string;
}) {
  await loadOwner(workspaceId);
  const live = await liveSubscription(workspaceId);
  const before = live?.toObject();

  switch (body.action) {
    case 'extend_trial': {
      if (!live || live.status !== 'trialing') throw new BillingError(409, 'NOT_TRIALING', 'Workspace is not in a trial');
      const days = Number(body.days);
      if (!(days > 0 && days <= 365)) throw new BillingError(422, 'INVALID_DAYS', 'days must be 1–365');
      live.trialEnd = new Date(live.trialEnd!.getTime() + days * DAY);
      if (live.engine === 'ours') {
        // Our engine charges on OUR date, so the mandate stays valid.
        live.nextChargeAt = live.trialEnd;
        live.noticeSentFor = undefined;
        live.trialNoticeSentAt = undefined;
      } else {
        // A gateway-run subscription would still debit on the original date — the owner must re-authorise.
        live.renewalMode = 'manual';
        live.mandateReauthRequired = true;
        await cancelGatewaySubscriptionQuietly(live, 'trial extended by superadmin');
      }
      break;
    }
    case 'extend_grace': {
      if (!live || live.status !== 'past_due') throw new BillingError(409, 'NOT_PAST_DUE', 'Workspace is not past due');
      const days = Number(body.days);
      if (!(days > 0 && days <= 90)) throw new BillingError(422, 'INVALID_DAYS', 'days must be 1–90');
      live.graceEndsAt = new Date((live.graceEndsAt || new Date()).getTime() + days * DAY);
      break;
    }
    case 'set_plan': {
      // Comp / Enterprise / offline billing: replaces any live subscription with a manual one.
      const planCode = String(body.planCode || '') as PlanTier;
      const plans = await getPlans();
      if (!plans.get(planCode) || planCode === 'free') throw new BillingError(422, 'INVALID_PLAN', 'planCode must be a paid plan');
      const periodEnd = body.periodEnd ? new Date(body.periodEnd) : null;
      if (!periodEnd || Number.isNaN(periodEnd.getTime()) || periodEnd.getTime() <= Date.now()) throw new BillingError(422, 'INVALID_PERIOD_END', 'periodEnd must be a future date');
      const { modules, unknown } = normaliseModules(body.modules);
      if (unknown.length) throw new BillingError(422, 'UNKNOWN_MODULE', `Unknown module: ${unknown.join(', ')}`);
      const owner = await loadOwner(workspaceId);
      const currency = billingCurrencyFor(owner);
      const setSeats = Number.isInteger(Number(body.seats)) && Number(body.seats) >= 1 ? Number(body.seats) : undefined;
      if (setSeats && !body.force) {
        const used = await seatsUsed(workspaceId);
        if (setSeats + FREE_OWNER_SEATS < used) throw new BillingError(422, 'SEATS_BELOW_TEAM_SIZE', `${used} people hold a seat (the owner included) — set at least ${used - FREE_OWNER_SEATS} seats, or pass force: true to lock the newest members out`, { used, seats: setSeats });
      }
      if (live) {
        await stopBillingQuietly(live, 'replaced by superadmin plan');
        pushHistory(live, 'cancelled', 'replaced_by_superadmin', actor);
        live.endedAt = new Date();
        live.nextChargeAt = undefined;
        await live.save();
      }
      const amountMinor = Math.max(0, Math.round(Number(body.amountMinor) || 0));
      const t = taxFor(amountMinor, gstFor(owner, currency));
      const created = await Subscription.create({
        workspaceId, billingType: body.billingType === 'recurring' ? 'recurring' : 'prepaid', planCode,
        modules: modules.length ? modules : undefined, interval: body.interval || 'year', currency,
        seats: setSeats,
        amountMinor, taxMinor: t.taxMinor, totalMinor: t.totalMinor,
        gateway: 'manual', status: 'active', renewalMode: 'manual',
        currentPeriodStart: new Date(), currentPeriodEnd: periodEnd,
        customLimits: body.customLimits ?? null, notes: body.note,
        history: [{ at: new Date(), to: 'active', reason: 'superadmin_set_plan', actor }],
      });
      await audit({ workspaceId, actor, action: 'subscription.override.set_plan', targetType: 'Subscription', targetId: String(created._id), before, after: created.toObject(), note: body.note });
      await refreshBillingCache(workspaceId);
      return created;
    }
    case 'set_limits': {
      if (!live) throw new BillingError(409, 'NO_ACTIVE_PLAN', 'No live subscription to set limits on');
      live.customLimits = body.customLimits ?? null;
      live.markModified('customLimits');
      break;
    }
    case 'end_now': {
      if (!live) throw new BillingError(409, 'NO_ACTIVE_PLAN', 'No live subscription');
      await stopBillingQuietly(live, 'ended by superadmin');
      pushHistory(live, 'cancelled', 'ended_by_superadmin', actor);
      live.endedAt = new Date();
      live.nextChargeAt = undefined;
      await live.save();
      await partnerEnded(live);
      await audit({ workspaceId, actor, action: 'subscription.override.end_now', targetType: 'Subscription', targetId: String(live._id), before, note: body.note });
      await refreshBillingCache(workspaceId);
      return live;
    }
    default:
      throw new BillingError(422, 'INVALID_ACTION', 'Unknown action');
  }
  live!.history.push({ at: new Date(), from: live!.status, to: live!.status, reason: `superadmin_${body.action}`, actor } as any);
  await live!.save();
  await audit({ workspaceId, actor, action: `subscription.override.${body.action}`, targetType: 'Subscription', targetId: String(live!._id), before, after: live!.toObject(), note: body.note });
  await refreshBillingCache(workspaceId);
  return live!;
}

/** Superadmin records an offline payment (bank transfer etc.) against a manual subscription. */
export async function recordManualPayment(workspaceId: Id, actor: string, body: { amountMinor: number; reference: string; paidAt?: string; periodEnd?: string }) {
  const sub = await liveSubscription(workspaceId);
  if (!sub || sub.gateway !== 'manual') throw new BillingError(409, 'NOT_MANUAL', 'Workspace has no manually billed plan');
  const amount = Math.round(Number(body.amountMinor));
  if (!(amount > 0)) throw new BillingError(422, 'INVALID_AMOUNT', 'amountMinor must be positive (GST-inclusive)');
  if (!body.reference) throw new BillingError(422, 'REFERENCE_REQUIRED', 'reference (UTR / cheque no.) is required');
  const paidAt = body.paidAt ? new Date(body.paidAt) : new Date();
  const periodEnd = body.periodEnd ? new Date(body.periodEnd) : undefined;
  const result = await finalizePayment({
    workspaceId, gateway: 'manual', purpose: 'manual', subscriptionId: sub._id, actor, skipAmountCheck: true,
    payment: { paymentId: `manual_${body.reference}`, status: 'succeeded', amountMinor: amount, currency: sub.currency, paidAt },
    manual: { periodEnd },
  });
  await audit({ workspaceId, actor, action: 'payment.manual_recorded', targetType: 'Subscription', targetId: String(sub._id), after: { ...body, applied: result.applied } });
  if (!result.applied && !result.duplicate) throw new BillingError(422, 'NOT_APPLIED', result.needsReview || 'Payment could not be applied');
  return result.payment || null;
}

/**
 * "Move to current prices" (plan §3.4): the subscription's next charge on or
 * after `effectiveAt` (≥ 7 days from now, so the owner is told in time) uses
 * today's catalogue prices for the same tier and modules.
 */
export async function repriceSubscription(subscriptionId: Id, actor: string, opts: { noticeDays?: number } = {}) {
  const sub = await Subscription.findById(subscriptionId);
  if (!sub || !['trialing', 'active', 'past_due'].includes(sub.status)) throw new BillingError(404, 'NOT_LIVE', 'Subscription is not live');
  if (sub.billingType === 'prepaid') throw new BillingError(409, 'PREPAID_FIXED', 'Prepaid terms are paid in full and never change mid-term');
  if (sub.engine !== 'ours') throw new BillingError(409, 'GATEWAY_RUN', 'This subscription is charged by the gateway — it needs a new authorisation to change price');
  const noticeDays = Math.max(7, Math.round(Number(opts.noticeDays) || 7));
  const target = await snapshotAtCurrentPrices(snapOf(sub), { seats: snapOf(sub).seats ? undefined : await v2SeatsFor(sub) });
  if (target.monthlyMinor === snapOf(sub).monthlyMinor && target.seats === snapOf(sub).seats) return { changed: false, subscriptionId: String(sub._id) };
  const effectiveAt = new Date(Date.now() + noticeDays * DAY);
  // A reprice is its own slot: the unit prices the owner is told about are stored, and applied on top of whichever plan is charged next.
  // The customer's pending downgrade is left alone, and they can't cancel this (F01 / F02).
  sub.pendingReprice = repriceFromSnapshot(target, effectiveAt, actor);
  if (sub.pendingChange?.reason === 'reprice') sub.pendingChange = null; // a legacy reprice is replaced by this one
  await sub.save();
  await audit({ workspaceId: sub.workspaceId, actor, action: 'subscription.repriced', targetType: 'Subscription', targetId: String(sub._id), before: { monthlyMinor: monthlyOf(sub) }, after: { monthlyMinor: target.monthlyMinor, effectiveAt } });
  await notifyOwner(sub.workspaceId, 'plan-change-scheduled', 'Your plan price is changing',
    `From your first charge on or after ${day(effectiveAt)}, your plan will cost ${money(pendingSnapshotAfter(sub, target).totalMinor, sub.currency)} a month (incl. GST). Nothing else changes.`);
  return { changed: true, subscriptionId: String(sub._id), effectiveAt, monthlyMinor: target.monthlyMinor };
}

/** What the owner will pay a month once the reprice lands — on their pending downgrade if they have one. */
function pendingSnapshotAfter(sub: ISubscription, repriced: IPriceSnapshot): { totalMinor: number } {
  const change = customerChange(sub.pendingChange);
  const base = change?.snapshot ? applyReprice(change.snapshot as IPriceSnapshot, sub.pendingReprice as any) : repriced;
  return { totalMinor: taxFor(base.monthlyMinor, subGst(sub)).totalMinor };
}

/** SuperAdmin: withdraw a scheduled reprice (customers can't). */
export async function cancelReprice(subscriptionId: Id, actor: string) {
  const sub = await Subscription.findById(subscriptionId);
  if (!sub) throw new BillingError(404, 'NOT_FOUND', 'Subscription not found');
  const { reprice } = splitPending(sub.pendingChange as any, sub.pendingReprice as any);
  if (!reprice) throw new BillingError(404, 'NO_SCHEDULED_REPRICE', 'No reprice is scheduled');
  sub.pendingReprice = null;
  if (sub.pendingChange?.reason === 'reprice') sub.pendingChange = null;
  await sub.save();
  await audit({ workspaceId: sub.workspaceId, actor, action: 'subscription.reprice_cancelled', targetType: 'Subscription', targetId: String(sub._id), before: reprice });
  await refreshBillingCache(sub.workspaceId);
  return { ok: true };
}

/** Bulk reprice: every live monthly subscription on our engine, optionally only those with a tier / module. */
export async function repriceAll(actor: string, filter: { tierCode?: string; moduleKey?: string; noticeDays?: number }) {
  const q: Record<string, unknown> = { engine: 'ours', billingType: 'recurring', status: { $in: ['trialing', 'active', 'past_due'] } };
  if (filter.tierCode) q.planCode = String(filter.tierCode).toLowerCase();
  if (filter.moduleKey) q.modules = filter.moduleKey;
  const subs = await Subscription.find(q).select('_id').limit(5000);
  let changed = 0;
  for (const s of subs) {
    try { if ((await repriceSubscription(s._id, actor, { noticeDays: filter.noticeDays })).changed) changed++; }
    catch (err) { console.error(`[billing] reprice ${s._id} failed`, (err as Error).message); }
  }
  return { matched: subs.length, changed };
}

export type { SubscriptionStatus, CheckoutDescriptor };
