/**
 * What a captured payment DOES, applied inside the finalizePayment()
 * transaction (BILLING_V2_PLAN.md §7). Every function here only writes with
 * the given session and never calls a gateway; gateway work (revoking a
 * replaced mandate …) is returned as `afterCommit` steps.
 *
 * A payment that can't be applied safely (money for a cancelled purchase, a
 * second scheduled purchase …) throws NeedsReviewError: the transaction rolls
 * back, the payment is recorded as captured-but-needs-review, and nothing
 * opens until a SuperAdmin decides.
 */
import mongoose, { ClientSession } from 'mongoose';
import Subscription, { ISubscription, IPriceSnapshot, LIVE_SUBSCRIPTION_STATUSES } from '../../models/Subscription';
import { IPaymentIntent } from '../../models/PaymentIntent';
import { BillingPaymentPurpose } from '../../models/BillingPayment';
import { GatewayCode, invoiceBrand } from '../../config/payments';
import { BillingCurrency } from '../../config/plans';
import { moduleDef, canonicalModuleKey } from '../../config/billingModules';
import { NormalizedPayment, NormalizedSubscription } from './types';
import { addInterval, anchorDayOf, prepaidTermStart } from './proration';
import { migrateLegacyReprice, customerChange } from './repricing';
import { taxFor, snapshotGst, invoiceLinesFor } from './pricing';
import { pushHistory, money, day } from './billingSupport';
import { NeedsReviewError } from './tx';
import UsageAddOn from '../../models/UsageAddOn';
import ExtraPurchase from '../../models/ExtraPurchase';
import { ADDON_VALID_MONTHS } from '../addOnUsage';
import { grantPurchasedCredits } from '../emailCreditService';
import { grantPurchasedCredits as grantUsageCredits } from '../usageCreditService';
import { invalidateEntitlements } from '../entitlementService';
import { stopBillingQuietly, cancelGatewaySubscriptionQuietly } from './gatewayOps';

type Id = string | mongoose.Types.ObjectId;
const DAY = 86_400_000;

export interface Notice { event: string; title: string; message: string; link?: string }
export interface PartnerEvt { eventId: string; type: string; data: Record<string, unknown> }

export interface EffectInput {
  workspaceId: Id;
  gateway: GatewayCode;
  purpose: BillingPaymentPurpose;
  intent?: IPaymentIntent | null;
  subscriptionId?: Id;
  payment: NormalizedPayment;
  paidAt: Date;
  /** 1 = the workspace's first captured payment ever. */
  paymentIndex: number;
  actor: string;
  ns?: NormalizedSubscription;
  manual?: { periodStart?: Date; periodEnd?: Date };
}

export interface EffectResult {
  subscription?: ISubscription | null;
  planCode?: string;
  periodStart?: Date;
  periodEnd?: Date;
  description?: string;
  /** Itemised invoice lines (seats, modules, tier, less coupon) — must add up to the taxable amount. */
  lines?: { description: string; amountMinor: number }[];
  notify: Notice[];
  partner: PartnerEvt[];
  couponRedemptionId?: Id;
  discountMinor?: number;
  afterCommit: Array<() => Promise<void>>;
}

// ─── helpers ───────────────────────────────────────────────────────────────

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function describeSnapshot(snap: Pick<IPriceSnapshot, 'tierCode' | 'modules'> & { seats?: number }): string {
  const mods = snap.modules.map((m) => moduleDef(canonicalModuleKey(m.key) || m.key)?.name || m.key).join(', ');
  if (snap.seats) return `plan (${snap.seats} seat${snap.seats === 1 ? '' : 's'}${mods ? `, ${mods}` : ''}, ${cap(snap.tierCode)} usage)`;
  return `${cap(snap.tierCode)} plan${mods ? ` with ${mods}` : ''}`;
}

/** Invoice lines for one paid period of a snapshot (null → the invoice uses one summary line). */
export function snapshotInvoiceLines(snap: IPriceSnapshot | null | undefined, termMonths: number, discountMinor: number, taxableMinor: number) {
  if (!snap) return undefined;
  const moduleNames = Object.fromEntries(snap.modules.map((m) => [m.key, moduleDef(canonicalModuleKey(m.key) || m.key)?.name || m.key]));
  return invoiceLinesFor(snap, { termMonths, discountMinor, taxableMinor, moduleNames, tierName: cap(snap.tierCode), prefix: invoiceBrand() }) || undefined;
}

/** Copy a price snapshot onto a subscription (tier, modules, per-period amounts). */
export function applySnapshot(sub: ISubscription, snap: IPriceSnapshot): void {
  sub.priceSnapshot = snap;
  sub.planCode = snap.tierCode;
  sub.modules = snap.modules.map((m) => m.key);
  if (snap.seats) sub.seats = snap.seats;
  sub.currency = snap.currency;
  if (sub.billingType === 'prepaid') {
    sub.amountMinor = snap.taxableMinor;
    sub.taxMinor = snap.taxMinor;
    sub.totalMinor = snap.totalMinor;
  } else {
    const t = taxFor(snap.monthlyMinor, snapshotGst(snap));
    sub.amountMinor = t.taxableMinor;
    sub.taxMinor = t.taxMinor;
    sub.totalMinor = t.totalMinor;
  }
  sub.markModified('priceSnapshot');
}

/** Partner `subscription.created` — sent once, when a subscription first becomes paid (or its first period is fully discounted). */
export function firstPaidPartnerEvent(sub: ISubscription): PartnerEvt {
  return {
    eventId: `sub-active:${sub.gatewaySubscriptionId || sub._id}`,
    type: 'subscription.created',
    data: { orgCode: String(sub.workspaceId), plan: sub.planCode, subscriptionId: sub.gatewaySubscriptionId || String(sub._id), status: 'active' },
  };
}

function paidNotice(amountMinor: number, currency: string): Notice {
  return { event: 'payment-received', title: 'Payment received', message: `We received ${money(amountMinor, currency)}. Your invoice is available on the Billing page.` };
}

function emptyResult(): EffectResult {
  return { notify: [], partner: [], afterCommit: [] };
}

async function subFor(input: EffectInput, session?: ClientSession): Promise<ISubscription | null> {
  const id = input.intent?.subscriptionId || input.subscriptionId || input.intent?.metadata?.subscriptionId;
  if (!id) return null;
  return Subscription.findById(id).session(session || null);
}

// ─── prepaid purchase / renewal ────────────────────────────────────────────

async function prepaidPurchase(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  const intent = input.intent!;
  const meta = intent.metadata || {};
  const snap = meta.snapshot as IPriceSnapshot;
  const termMonths = Number(meta.termMonths || snap?.termMonths);
  if (!snap || !termMonths) throw new NeedsReviewError('prepaid intent has no price snapshot');
  const workspaceId = input.workspaceId;
  const now = input.paidAt;
  const out = emptyResult();

  // Re-run of an applied purchase (reconcile after a crash without transactions): nothing new to create.
  const already = await Subscription.findOne({ paymentIntentId: intent._id }).session(session || null);
  if (already) {
    return { ...out, subscription: already, planCode: already.planCode, periodStart: already.currentPeriodStart, periodEnd: already.currentPeriodEnd,
      description: `${invoiceBrand()} CRM — ${describeSnapshot(snap)}, prepaid ${termMonths} months`, couponRedemptionId: meta.couponRedemptionId, discountMinor: snap.discountMinor };
  }
  const scheduled = await Subscription.findOne({ workspaceId, isExtra: { $ne: true }, status: 'scheduled' }).session(session || null);
  if (scheduled) throw new NeedsReviewError('a purchase is already scheduled to start for this workspace');

  const live = await Subscription.findOne({ workspaceId, isExtra: { $ne: true }, status: { $in: LIVE_SUBSCRIPTION_STATUSES } }).session(session || null);
  // One shared rule for the checkout preview and this finaliser (F04): a paid period still running → start when it ends;
  // past due (grace) → start where the unpaid period began, so grace days are never free; otherwise the payment date.
  const term = prepaidTermStart(live, now);
  const start = term.start;
  const status = term.status;

  // Buying while a PAID period runs: start when it ends (no overlap, nothing lost).
  if (live && status === 'scheduled') {
    if (live.billingType !== 'prepaid' && !live.cancelAtPeriodEnd) {
      live.cancelAtPeriodEnd = true;
      live.cancelledAt = now;
      live.cancelReason = 'switched_to_prepaid';
      live.pendingChange = null;
      live.history.push({ at: now, from: live.status, to: live.status, reason: 'switched_to_prepaid', actor: input.actor } as any);
      await live.save({ session });
      // A gateway-run monthly plan (PayPal) must not bill the next cycle. (A charge our engine already
      // raised for the next period is sent to review when it lands — see recurringCharge.)
      if (live.engine !== 'ours' && live.gatewaySubscriptionId) {
        const toCancel = { gateway: live.gateway, gatewaySubscriptionId: live.gatewaySubscriptionId };
        out.afterCommit.push(async () => { await cancelGatewaySubscriptionQuietly(toCancel, 'switched to prepaid', true); });
      }
    }
  } else if (live) {
    // Trial, past due / grace, or an unpaid checkout: the prepaid term starts now and replaces it.
    const stopped = { gateway: live.gateway, gatewaySubscriptionId: live.gatewaySubscriptionId, mandate: live.mandate ? { ...((live.mandate as any).toObject?.() ?? live.mandate) } : null };
    pushHistory(live, 'cancelled', 'replaced_by_prepaid', input.actor);
    live.endedAt = now;
    live.nextChargeAt = undefined;
    await live.save({ session });
    out.afterCommit.push(() => stopBillingQuietly(stopped as any, 'replaced by prepaid'));
    // A monthly coupon the replaced plan never used goes back (its hold would otherwise never be released).
    if (live.couponPending && live.couponRedemptionId) {
      const held = live.couponRedemptionId;
      out.afterCommit.push(async () => {
        const { releaseCoupon } = await import('./couponService');
        await releaseCoupon(held, 'replaced_by_prepaid');
      });
    }
  }

  const anchorDay = start.getUTCDate();
  const end = addInterval(start, 'month', termMonths, anchorDay);
  const [sub] = await Subscription.create([{
    workspaceId,
    billingType: 'prepaid',
    engine: 'ours',
    planCode: snap.tierCode,
    modules: snap.modules.map((m) => m.key),
    seats: snap.seats,
    termMonths,
    priceSnapshot: snap,
    billingAnchorDay: anchorDay,
    // What was paid, kept apart from the plan mix so a later change can't rewrite it (F11).
    purchase: { termMonths, grossMinor: snap.grossMinor, discountMinor: snap.discountMinor, taxableMinor: snap.taxableMinor, taxMinor: snap.taxMinor, totalMinor: snap.totalMinor, paymentIntentId: intent._id, paidAt: now },
    adjustments: [],
    currency: snap.currency,
    amountMinor: snap.taxableMinor,
    taxMinor: snap.taxMinor,
    totalMinor: snap.totalMinor,
    gateway: input.gateway,
    gatewayOrderId: intent.gatewayOrderId,
    paymentIntentId: intent._id,
    status,
    currentPeriodStart: start,
    currentPeriodEnd: end,
    renewalMode: 'manual',
    paidCount: 1,
    lastPaymentAt: now,
    couponRedemptionId: meta.couponRedemptionId,
    history: [{ at: now, to: status, reason: status === 'scheduled' ? 'prepaid_scheduled' : 'prepaid_paid', actor: input.actor }],
  }], { session });

  out.subscription = sub;
  out.planCode = sub.planCode;
  out.periodStart = start;
  out.periodEnd = end;
  out.description = `${invoiceBrand()} CRM — ${describeSnapshot(snap)}, prepaid ${termMonths} months`;
  out.lines = snapshotInvoiceLines(snap, termMonths, snap.discountMinor || 0, intent.amountMinor);
  out.couponRedemptionId = meta.couponRedemptionId;
  out.discountMinor = snap.discountMinor;
  out.notify.push(paidNotice(intent.totalMinor, intent.currency));
  out.notify.push(status === 'scheduled'
    ? { event: 'plan-change-scheduled', title: 'Your prepaid plan is booked', message: `Your ${termMonths}-month ${describeSnapshot(snap)} starts on ${day(start)}, when your current plan ends, and runs to ${day(end)}.` }
    : { event: 'plan-changed', title: 'Your prepaid plan is active', message: `Your ${describeSnapshot(snap)} is active until ${day(end)}.` });
  if (input.paymentIndex === 1) out.partner.push(firstPaidPartnerEvent(sub));
  return out;
}

// ─── our recurring engine: a monthly charge (also pay-now on it) ───────────

async function recurringCharge(input: EffectInput, session: ClientSession | undefined, reason: 'charged' | 'paid_now'): Promise<EffectResult> {
  const intent = input.intent!;
  const meta = intent.metadata || {};
  const sub = await subFor(input, session);
  if (!sub) throw new NeedsReviewError('charge captured but its subscription was not found');
  if (['cancelled', 'scheduled', 'incomplete'].includes(sub.status)) {
    throw new NeedsReviewError(`charge captured for a ${sub.status} subscription`);
  }
  if (sub.status === 'expired') {
    const other = !sub.isExtra && await Subscription.exists({ workspaceId: sub.workspaceId, isExtra: { $ne: true }, status: { $in: LIVE_SUBSCRIPTION_STATUSES }, _id: { $ne: sub._id } }).session(session || null);
    if (other) throw new NeedsReviewError('late charge on an expired subscription while another plan is live');
  }
  const out = emptyResult();
  const now = input.paidAt;
  const wasTrial = sub.status === 'trialing';
  const firstPaid = sub.paidCount === 0;
  const start = meta.periodStart ? new Date(meta.periodStart) : (sub.currentPeriodEnd || now);
  const end = meta.periodEnd ? new Date(meta.periodEnd) : addInterval(start, 'month', 1, anchorDayOf(sub, start));

  // Same payment applied before (reconcile re-run after a crash without transactions): nothing to do.
  if (sub.lastPaymentAt?.getTime() === now.getTime() && sub.currentPeriodEnd?.getTime() === end.getTime()) {
    const discounted = Number(meta.discountMinor) > 0;
    return { ...out, subscription: sub, planCode: sub.planCode, periodStart: start, periodEnd: end,
      couponRedemptionId: discounted ? sub.couponRedemptionId : undefined, discountMinor: discounted ? Number(meta.discountMinor) : undefined };
  }
  // That period is already paid (a pay-now and a mandate debit both landed, or a late older attempt).
  if (sub.paidCount > 0 && sub.currentPeriodEnd && end.getTime() <= sub.currentPeriodEnd.getTime()) {
    throw new NeedsReviewError(`the period to ${day(end)} is already paid`);
  }
  // A charge for a period after the plan was cancelled (it was raised before the cancel / switch to prepaid).
  const paidThrough = sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd;
  if (sub.cancelAtPeriodEnd && paidThrough && start.getTime() >= paidThrough.getTime() - DAY) {
    throw new NeedsReviewError('charge for a period after the plan was cancelled — refund it');
  }

  if (meta.snapshotAfter) {
    applySnapshot(sub, meta.snapshotAfter as IPriceSnapshot);
    // Clear only what this charge applied (F01 / F02). Charges raised before the flags existed applied the customer's change.
    const changeApplied = meta.changeApplied !== undefined ? !!meta.changeApplied : true;
    const repriceApplied = !!meta.repriceApplied;
    if (changeApplied) sub.pendingChange = null;
    if (repriceApplied) {
      sub.pendingReprice = null;
      if (sub.pendingChange?.reason === 'reprice') sub.pendingChange = null; // a legacy reprice
    }
    out.notify.push(changeApplied
      ? { event: 'plan-changed', title: 'Your plan has changed', message: `Your workspace is now on the ${describeSnapshot(meta.snapshotAfter)}.` }
      : { event: 'plan-changed', title: 'Your plan price has changed', message: `Your ${describeSnapshot(meta.snapshotAfter)} is now charged at ${money(sub.totalMinor, sub.currency)} a month (incl. GST).` });
  }
  const why = wasTrial ? 'trial_converted' : sub.status === 'past_due' ? `${reason}_after_failure` : sub.status === 'expired' ? 'reactivated_by_payment' : reason;
  pushHistory(sub, 'active', why, input.actor);
  sub.endedAt = undefined;
  if (!sub.billingAnchorDay) sub.billingAnchorDay = start.getUTCDate(); // the cycle's billing day, set once (F10)
  sub.currentPeriodStart = start;
  sub.currentPeriodEnd = end;
  sub.nextChargeAt = end;
  sub.noticeSentFor = undefined;
  sub.chargeIntentId = undefined;
  sub.retryCount = 0;
  sub.pastDueSince = undefined;
  sub.graceEndsAt = undefined;
  sub.remindersSent = [];
  sub.paidCount += 1;
  sub.lastPaymentAt = now;
  if (Number(meta.discountMinor) > 0) {
    sub.couponPending = false;
    out.couponRedemptionId = sub.couponRedemptionId;
    out.discountMinor = Number(meta.discountMinor);
  }
  await sub.save({ session });

  out.subscription = sub;
  out.planCode = sub.planCode;
  out.periodStart = start;
  out.periodEnd = end;
  const snap = sub.priceSnapshot;
  out.description = `${invoiceBrand()} CRM — ${snap ? describeSnapshot(snap) : `${cap(sub.planCode)} plan`}, monthly`;
  out.lines = snapshotInvoiceLines(snap, 1, Number(meta.discountMinor) || 0, intent.amountMinor);
  out.notify.push(paidNotice(intent.totalMinor, intent.currency));
  if (firstPaid && !sub.isExtra) out.partner.push(firstPaidPartnerEvent(sub)); // an extra purchase is not a new subscription for the partner
  return out;
}

// ─── module / tier change (prorated, applied now) ──────────────────────────

async function planChange(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  const intent = input.intent!;
  const meta = intent.metadata || {};
  const sub = await subFor(input, session);
  if (!sub || !['trialing', 'active', 'past_due'].includes(sub.status)) throw new NeedsReviewError('plan change paid but the subscription is no longer live');
  const out = emptyResult();
  migrateLegacyReprice(sub); // a reprice stored the old way must survive this change (F01)
  if (meta.snapshotAfter) {
    const before = sub.priceSnapshot;
    // A prepaid term keeps its term length and dates; the snapshot records the new monthly mix.
    const next: IPriceSnapshot = sub.billingType === 'prepaid' && before
      ? { ...meta.snapshotAfter, termMonths: before.termMonths, grossMinor: before.grossMinor, discountMinor: before.discountMinor, taxableMinor: before.taxableMinor, taxMinor: before.taxMinor, totalMinor: before.totalMinor }
      : meta.snapshotAfter;
    if (sub.billingType === 'prepaid' && before) {
      // Keep what was originally paid in `purchase`; each paid change is an adjustment with its payment (F11).
      if (!sub.purchase) sub.purchase = { termMonths: before.termMonths, grossMinor: before.grossMinor, discountMinor: before.discountMinor, taxableMinor: before.taxableMinor, taxMinor: before.taxMinor, totalMinor: before.totalMinor };
      sub.adjustments = [...(sub.adjustments || []), { at: input.paidAt, paymentIntentId: intent._id as any, description: `Plan change: ${describeSnapshot(meta.snapshotAfter)}`, taxableMinor: intent.amountMinor, taxMinor: intent.taxMinor, totalMinor: intent.totalMinor }];
      sub.markModified('purchase');
    }
    applySnapshot(sub, next);
    // The customer's own scheduled change is replaced by this paid one; a reprice has its own slot.
    // F14: when the change also removed something, the removal is scheduled for the next charge / renewal — no credit now.
    sub.pendingChange = meta.deferredAfter && sub.currentPeriodEnd
      ? { planCode: meta.deferredAfter.tierCode, modules: meta.deferredAfter.modules.map((m: any) => m.key), seats: meta.deferredAfter.seats, snapshot: meta.deferredAfter, reason: 'downgrade', effectiveAt: sub.currentPeriodEnd } as any
      : null;
  } else if (meta.planCode) {
    sub.planCode = meta.planCode; // legacy v1 intent
  }
  sub.history.push({ at: input.paidAt, from: sub.status, to: sub.status, reason: 'plan_change_paid', actor: input.actor } as any);
  if (sub.billingType !== 'prepaid' && sub.engine !== 'ours' && sub.gatewaySubscriptionId) {
    // A gateway-run subscription (PayPal) keeps charging the old amount: stop it at the cycle end and ask for auto-pay at the new amount.
    const toCancel = { gateway: sub.gateway, gatewaySubscriptionId: sub.gatewaySubscriptionId };
    sub.renewalMode = 'manual';
    sub.mandateReauthRequired = true;
    out.afterCommit.push(async () => { await cancelGatewaySubscriptionQuietly(toCancel, 'plan changed', true); });
    out.notify.push({ event: 'autopay-required', title: 'Set up auto-pay for your new plan', message: `To keep renewals automatic at the new amount, set up auto-pay again before ${day(sub.currentPeriodEnd)}.`, link: '/dashboard/billing?action=autopay' });
  }
  await sub.save({ session });
  out.subscription = sub;
  out.planCode = sub.planCode;
  out.periodStart = input.paidAt;
  out.periodEnd = sub.currentPeriodEnd;
  out.description = `${invoiceBrand()} CRM — change to ${sub.priceSnapshot ? describeSnapshot(sub.priceSnapshot) : `${cap(sub.planCode)} plan`} (prorated to ${day(sub.currentPeriodEnd)})`;
  out.notify.push(paidNotice(intent.totalMinor, intent.currency));
  out.notify.push({ event: 'plan-changed', title: 'Your plan has been updated', message: `Your workspace is now on the ${sub.priceSnapshot ? describeSnapshot(sub.priceSnapshot) : sub.planCode}.` });
  return out;
}

// ─── gateway-run subscriptions (PayPal USD monthly, legacy v1) ─────────────

function chargePeriod(sub: ISubscription, paidAt: Date, ns?: NormalizedSubscription): { start: Date; end: Date } {
  if (ns?.currentStart && ns?.currentEnd && ns.currentEnd.getTime() > paidAt.getTime()) return { start: ns.currentStart, end: ns.currentEnd };
  const interval = sub.interval || 'month';
  let start: Date;
  if (sub.status === 'incomplete' || sub.status === 'trialing' || !sub.currentPeriodEnd) start = paidAt;
  else if (sub.currentPeriodEnd.getTime() - paidAt.getTime() > 3 * DAY) start = sub.currentPeriodStart || paidAt;
  else start = sub.currentPeriodEnd;
  return { start, end: addInterval(start, interval) };
}

async function gatewayCharge(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  const sub = await subFor(input, session);
  if (!sub) throw new NeedsReviewError('gateway charge for an unknown subscription');
  if (['cancelled', 'scheduled'].includes(sub.status)) throw new NeedsReviewError(`gateway charged a ${sub.status} subscription`);
  if (sub.status === 'expired') {
    const other = !sub.isExtra && await Subscription.exists({ workspaceId: sub.workspaceId, isExtra: { $ne: true }, status: { $in: LIVE_SUBSCRIPTION_STATUSES }, _id: { $ne: sub._id } }).session(session || null);
    if (other) throw new NeedsReviewError('gateway charged an expired subscription while another plan is live');
    sub.endedAt = undefined;
  }
  const amount = input.payment.amountMinor;
  const out = emptyResult();
  const { start, end } = chargePeriod(sub, input.paidAt, input.ns);
  // The amount is ALWAYS checked (F03). If the customer's scheduled change is due, the charge must be the NEW amount —
  // a gateway still billing the old fixed amount means auto-pay was never re-authorised, so the plan is NOT reduced.
  const pc = customerChange(sub.pendingChange);
  const pcDue = !!pc && pc.effectiveAt.getTime() <= start.getTime() + DAY;
  const expected = pcDue && pc!.snapshot ? (pc!.snapshot as IPriceSnapshot).totalMinor : sub.totalMinor;
  const checkable = !(pcDue && !pc!.snapshot); // a legacy change with no snapshot has no known new amount
  if (checkable && amount !== undefined && expected > 0 && amount !== expected) {
    throw new NeedsReviewError(`gateway charged ${amount} but the expected amount is ${expected}${pcDue ? ' after the scheduled plan change — auto-pay was not authorised at the new amount' : ''}`);
  }
  if (pcDue) {
    if (pc!.snapshot) applySnapshot(sub, pc!.snapshot as IPriceSnapshot); // tier, modules, seats AND the per-period totals
    else { sub.planCode = pc!.planCode as any; }
    if (pc!.modules) sub.modules = pc!.modules;
    if (pc!.seats) sub.seats = pc!.seats;
    sub.pendingChange = null;
    out.notify.push({ event: 'plan-changed', title: 'Your plan has changed', message: `Your workspace is now on the ${sub.planCode} plan.` });
  }
  const firstPaid = sub.paidCount === 0;
  sub.paidCount += 1;
  sub.currentPeriodStart = start;
  sub.currentPeriodEnd = end;
  sub.pastDueSince = undefined;
  sub.graceEndsAt = undefined;
  sub.remindersSent = [];
  sub.lastPaymentAt = input.paidAt;
  if (sub.status !== 'active') pushHistory(sub, 'active', 'charged', input.actor);
  if (input.ns?.rawStatus) sub.gatewayStatus = input.ns.rawStatus;
  await sub.save({ session });
  out.subscription = sub;
  out.planCode = sub.planCode;
  out.periodStart = start;
  out.periodEnd = end;
  out.notify.push(paidNotice(amount ?? sub.totalMinor, input.payment.currency || sub.currency));
  if (firstPaid && !sub.isExtra) out.partner.push(firstPaidPartnerEvent(sub)); // an extra purchase is not a new subscription for the partner
  return out;
}

/** Pay-now on a gateway-run subscription: the old mandate may still retry, so it is cancelled. */
async function gatewayPayNow(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  const intent = input.intent!;
  const meta = intent.metadata || {};
  const sub = await subFor(input, session);
  if (!sub) throw new NeedsReviewError('pay-now for an unknown subscription');
  const out = emptyResult();
  if (sub.status === 'expired') {
    const other = !sub.isExtra && await Subscription.exists({ workspaceId: sub.workspaceId, isExtra: { $ne: true }, status: { $in: LIVE_SUBSCRIPTION_STATUSES }, _id: { $ne: sub._id } }).session(session || null);
    if (other) throw new NeedsReviewError('pay-now on an expired subscription while another plan is live');
  }
  if (meta.periodStart) sub.currentPeriodStart = new Date(meta.periodStart);
  if (meta.periodEnd) sub.currentPeriodEnd = new Date(meta.periodEnd);
  sub.pastDueSince = undefined;
  sub.graceEndsAt = undefined;
  sub.remindersSent = [];
  sub.paidCount += 1;
  sub.cancelAtPeriodEnd = false;
  sub.lastPaymentAt = input.paidAt;
  const toCancel = { gateway: sub.gateway, gatewaySubscriptionId: sub.gatewaySubscriptionId };
  if (sub.renewalMode === 'auto' || !sub.mandateReauthRequired) out.afterCommit.push(async () => { await cancelGatewaySubscriptionQuietly(toCancel, 'paid by pay-now'); });
  sub.renewalMode = 'manual';
  sub.mandateReauthRequired = true;
  pushHistory(sub, 'active', sub.status === 'expired' ? 'reactivated_by_payment' : 'paid_now', input.actor);
  sub.endedAt = undefined;
  await sub.save({ session });
  out.subscription = sub;
  out.planCode = sub.planCode;
  out.periodStart = sub.currentPeriodStart;
  out.periodEnd = sub.currentPeriodEnd;
  out.notify.push(paidNotice(intent.totalMinor, intent.currency));
  out.notify.push({ event: 'autopay-required', title: 'Set up auto-pay', message: `To keep renewals automatic, set up auto-pay again before ${day(sub.currentPeriodEnd)}.`, link: '/dashboard/billing?action=autopay' });
  return out;
}

// ─── manual (SuperAdmin-recorded offline payment) ──────────────────────────

async function manualPayment(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  const sub = await subFor(input, session);
  if (!sub) throw new NeedsReviewError('manual payment for an unknown subscription');
  const out = emptyResult();
  const start = input.manual?.periodStart || (sub.currentPeriodEnd && sub.currentPeriodEnd > input.paidAt ? sub.currentPeriodEnd : input.paidAt);
  const end = input.manual?.periodEnd || addInterval(start, sub.interval || 'year');
  if (end.getTime() <= start.getTime()) throw new NeedsReviewError('manual payment period ends before it starts');
  sub.currentPeriodEnd = end;
  sub.paidCount += 1;
  sub.lastPaymentAt = input.paidAt;
  if (sub.status !== 'active') { pushHistory(sub, 'active', 'manual_payment', input.actor); sub.pastDueSince = undefined; sub.graceEndsAt = undefined; sub.endedAt = undefined; }
  await sub.save({ session });
  out.subscription = sub;
  out.planCode = sub.planCode;
  out.periodStart = start;
  out.periodEnd = end;
  out.notify.push(paidNotice(input.payment.amountMinor ?? 0, input.payment.currency || sub.currency));
  return out;
}

// ─── usage add-on (top-up pack) ────────────────────────────────────────────

/**
 * A paid add-on pack: records it (storage / AI / WhatsApp allowances run for ADDON_VALID_MONTHS
 * from payment, see services/addOnUsage.ts) and puts the pack's emails on the workspace's email
 * credit balance. Runs inside the finaliser's transaction, so a pack is never half-applied, and
 * is idempotent per order (UsageAddOn.paymentIntentId is unique).
 */
async function creditTopup(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  const intent = input.intent;
  if (!intent) throw new NeedsReviewError('add-on payment has no order');
  const md: any = intent.metadata || {};
  const u = md.usage || {};
  if (!md.packCode || !md.packName || typeof md.usage !== 'object') {
    throw new NeedsReviewError('add-on order has no pack details');
  }
  const usage = {
    aiCredits: Math.max(0, Math.floor(Number(u.aiCredits) || 0)),
    emailCredits: Math.max(0, Math.floor(Number(u.emailCredits) || 0)),
    storageBytes: Math.max(0, Math.floor(Number(u.storageBytes) || 0)),
    whatsappCredits: Math.max(0, Math.floor(Number(u.whatsappCredits) || 0)),
  };
  const out = emptyResult();
  const startsAt = input.paidAt;
  const validMonths = Math.min(36, Math.max(1, Math.floor(Number(md.validMonths) || ADDON_VALID_MONTHS)));
  const expiresAt = addInterval(startsAt, 'month', validMonths);

  const already = await UsageAddOn.exists({ paymentIntentId: intent._id }).session(session || null);
  if (!already) {
    await UsageAddOn.create([{
      workspaceId: input.workspaceId, packCode: String(md.packCode), packName: String(md.packName), usage,
      currency: intent.currency, amountMinor: intent.amountMinor, taxMinor: intent.taxMinor, totalMinor: intent.totalMinor,
      paymentIntentId: intent._id, startsAt, expiresAt, status: 'active',
      emailsExpire: md.emailsExpire === true && usage.emailCredits > 0,
    }], { session });
    if (usage.emailCredits > 0) {
      await grantPurchasedCredits(input.workspaceId, usage.emailCredits, `Add-on purchased: ${md.packName}`, session);
    }
    if (usage.aiCredits > 0) await grantUsageCredits(input.workspaceId, 'aiCredits', usage.aiCredits, `Add-on purchased: ${md.packName}`, session);
    if (usage.whatsappCredits > 0) await grantUsageCredits(input.workspaceId, 'whatsappCredits', usage.whatsappCredits, `Add-on purchased: ${md.packName}`, session);
  }

  out.description = `${invoiceBrand()} CRM — ${md.packName} add-on`;
  out.periodStart = startsAt;
  out.periodEnd = expiresAt;
  // One line that equals the taxable amount, as the invoice requires.
  out.lines = [{ description: `${md.packName} usage add-on (${validMonths} ${validMonths === 1 ? 'month' : 'months'})`, amountMinor: intent.amountMinor }];
  out.notify.push({
    event: 'payment-received',
    title: 'Your add-on is active',
    message: `Your ${md.packName} add-on is active until ${day(expiresAt)}. We received ${money(input.payment.amountMinor ?? intent.totalMinor, input.payment.currency || intent.currency)}; your invoice is on the Billing page.`,
    link: '/dashboard/settings?tab=billing',
  });
  out.afterCommit.push(async () => { invalidateEntitlements(input.workspaceId); });
  return out;
}

// ─── extra purchase (seats + modules on top of a running plan) ─────────────

/**
 * A paid extra purchase: its own term, starting now. Creates one ExtraPurchase (unique per order, so a re-run grants
 * nothing twice) and leaves the main subscription alone — seats and modules join the pool while it runs.
 */
async function extraPurchase(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  const intent = input.intent;
  if (!intent) throw new NeedsReviewError('extra purchase has no order');
  const md: any = intent.metadata || {};
  const snap = md.snapshot as IPriceSnapshot | undefined;
  const termMonths = Number(md.termMonths || snap?.termMonths);
  const seats = Math.max(0, Math.floor(Number(md.seats ?? snap?.seats) || 0));
  const modules: string[] = Array.isArray(md.modules) ? md.modules.map(String) : (snap?.modules || []).map((m) => m.key);
  if (!snap || !termMonths || (!seats && !modules.length)) throw new NeedsReviewError('extra purchase order has no price snapshot');
  const out = emptyResult();
  const startsAt = input.paidAt;
  const endsAt = addInterval(startsAt, 'month', termMonths, startsAt.getUTCDate());

  const already = await ExtraPurchase.findOne({ paymentIntentId: intent._id }).session(session || null);
  const row = already || (await ExtraPurchase.create([{
    workspaceId: input.workspaceId, paymentIntentId: intent._id, seats, modules, termMonths, startsAt, endsAt, status: 'active',
    currency: intent.currency, monthlyMinor: snap.monthlyMinor, amountMinor: intent.amountMinor, taxMinor: intent.taxMinor, totalMinor: intent.totalMinor,
    seatPriceMinor: snap.seatPriceMinor, modulePricesMinor: snap.modules.map((m) => ({ key: m.key, monthlyMinor: m.monthlyMinor })),
  }], { session }))[0];

  const what = `${seats ? `${seats} seat${seats === 1 ? '' : 's'}` : ''}${seats && modules.length ? ' + ' : ''}${modules.map((k) => moduleDef(canonicalModuleKey(k) || k)?.name || k).join(', ')}`;
  out.description = `${invoiceBrand()} CRM — additional ${what}, ${termMonths} ${termMonths === 1 ? 'month' : 'months'}`;
  out.periodStart = row.startsAt;
  out.periodEnd = row.endsAt;
  out.discountMinor = snap.discountMinor;
  out.lines = snapshotInvoiceLines(snap, termMonths, snap.discountMinor, intent.amountMinor);
  out.notify.push({
    event: 'payment-received',
    title: 'Your extra seats and modules are active',
    message: `${what} is active until ${day(row.endsAt)}. We received ${money(input.payment.amountMinor ?? intent.totalMinor, input.payment.currency || intent.currency)}; your invoice is on the Billing page.`,
    link: '/dashboard/billing',
  });
  out.afterCommit.push(async () => { invalidateEntitlements(input.workspaceId); });
  return out;
}

/**
 * One payment for a plan renewal AND a separate extra purchase (seats / modules with their own term). Each half is applied
 * by the same code that applies it on its own, on a view of the order that carries only that half's metadata and amounts,
 * so the renewal and the extra can never drift from the stand-alone flows. The invoice lines of both are kept, and
 * they add up to the order's taxable amount. Runs in the finaliser's transaction, so it is all-or-nothing.
 */
async function renewalBundle(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  const intent = input.intent;
  if (!intent) throw new NeedsReviewError('renewal bundle has no order');
  const md: any = intent.metadata || {};
  const parts: { main?: any; extra?: any } = md.parts || {};
  if (!parts.main) throw new NeedsReviewError('renewal bundle has no plan part');
  const base: any = typeof (intent as any).toObject === 'function' ? (intent as any).toObject() : { ...intent };
  const view = (part: any): IPaymentIntent => ({
    ...base, _id: intent._id, gatewayOrderId: intent.gatewayOrderId,
    amountMinor: part.amountMinor, taxMinor: part.taxMinor, totalMinor: part.totalMinor, metadata: part.metadata,
  }) as unknown as IPaymentIntent;

  const main = await prepaidPurchase({ ...input, purpose: 'prepaid_purchase', intent: view(parts.main) }, session);
  const extra = parts.extra ? await extraPurchase({ ...input, purpose: 'extra_purchase', intent: view(parts.extra) }, session) : null;

  const out = emptyResult();
  out.subscription = main.subscription;
  out.planCode = main.planCode;
  out.periodStart = main.periodStart;
  out.periodEnd = main.periodEnd;
  out.couponRedemptionId = main.couponRedemptionId;
  out.discountMinor = (main.discountMinor || 0) + (extra?.discountMinor || 0);
  out.description = extra ? `${main.description} + ${String(extra.description || '').replace(/^.*? CRM — /, '')}` : main.description;
  const lines = [...(main.lines || []), ...(extra?.lines || [])];
  // A half with no itemised lines still has to show up on the invoice, as one line equal to its amount.
  if (!main.lines?.length) lines.unshift({ description: main.description || 'Plan renewal', amountMinor: parts.main.amountMinor });
  if (extra && !extra.lines?.length) lines.push({ description: extra.description || 'Additional seats and modules', amountMinor: parts.extra.amountMinor });
  out.lines = lines;
  out.notify = [...main.notify, ...(extra?.notify || [])];
  out.partner = [...main.partner, ...(extra?.partner || [])];
  out.afterCommit = [...main.afterCommit, ...(extra?.afterCommit || [])];
  return out;
}

// ─── dispatcher ────────────────────────────────────────────────────────────

export async function applyPaymentEffect(input: EffectInput, session?: ClientSession): Promise<EffectResult> {
  switch (input.purpose) {
    case 'prepaid_purchase': return prepaidPurchase(input, session);
    case 'recurring_charge': return recurringCharge(input, session, 'charged');
    case 'plan_change':      return planChange(input, session);
    case 'renewal_paynow': {
      const sub = await subFor(input, session);
      return sub?.engine === 'ours' ? recurringCharge(input, session, 'paid_now') : gatewayPayNow(input, session);
    }
    case 'subscription_charge': return gatewayCharge(input, session);
    case 'manual':              return manualPayment(input, session);
    case 'credit_topup':        return creditTopup(input, session);
    case 'extra_purchase':      return extraPurchase(input, session);
    case 'renewal_bundle':      return renewalBundle(input, session);
    default:
      throw new NeedsReviewError(`no handler for payment purpose ${input.purpose}`);
  }
}
