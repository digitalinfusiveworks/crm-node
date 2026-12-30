/**
 * Money in and out (BILLING_V2_PLAN.md §7): payment attempts, the single
 * finalisation path, refunds, disputes and the webhook event dispatcher.
 *
 * EVERY successful payment, whatever the gateway, goes through
 * finalizePayment(), which in ONE MongoDB transaction:
 *   1. claims the BillingPayment row (unique gateway + payment id) as captured
 *   2. applies its effect (paymentEffects.ts: period, term, plan change …)
 *   3. creates the GST invoice record (number reserved in the same transaction)
 *   4. redeems the coupon, queues the partner event and the outbox work
 *   5. marks the payment and its intent applied
 * After the commit, the outbox renders the invoice PDF to S3 and notifies the
 * owner. A crash rolls everything back; the retried webhook (or the reconcile
 * job) runs it again. A replayed event finds the payment applied and stops.
 *
 * Before any of that, the captured amount, currency and order are compared
 * with what we expected (the PaymentIntent). A mismatch is recorded as
 * captured + needsReview, the intent goes to `needs_review`, and NOTHING
 * opens until a SuperAdmin approves it.
 */
import mongoose, { ClientSession } from 'mongoose';
import { randomUUID as uuid } from 'crypto';
import BillingPayment, { IBillingPayment, BillingPaymentPurpose } from '../../models/BillingPayment';
import PaymentIntent, { IPaymentIntent, IntentPurpose } from '../../models/PaymentIntent';
import Subscription from '../../models/Subscription';
import { GatewayCode, appUrl } from '../../config/payments';
import { BillingCurrency } from '../../config/plans';
import { getAdapter } from './gatewayRegistry';
import { resolveContext } from './credentials';
import { GatewayEvent, NormalizedPayment, NormalizedSubscription, CheckoutDescriptor } from './types';
import { splitPaid, supplyTypeFor, hasGst } from './tax';
import { snapshotGst } from './pricing';
import { issueInvoiceRecord, issueCreditNote, getSellerProfile } from './invoiceService';
import { loadOwner, buyerDetails, customerInfo, notifyOwner, audit, money, BillingError, refreshBillingCache, gstFor } from './billingSupport';
import { enqueuePartnerEvent, dispatchWorkspace } from '../partnerBillingService';
import { isCommissionable, paymentIndexFor, invoicePaidPartnerEvent } from './commissionRules';
import { inTransaction, NeedsReviewError } from './tx';
import { applyPaymentEffect, EffectResult } from './paymentEffects';
import { enqueueOutbox, kickOutbox } from './outbox';
import { redeemCoupon } from './couponService';
import CouponRedemption from '../../models/CouponRedemption';

type Id = string | mongoose.Types.ObjectId;

const PURPOSE_FOR_INTENT: Record<IntentPurpose, BillingPaymentPurpose> = {
  prepaid_purchase: 'prepaid_purchase',
  recurring_charge: 'recurring_charge',
  plan_change: 'plan_change',
  renewal_paynow: 'renewal_paynow',
  credit_topup: 'credit_topup',
  extra_purchase: 'extra_purchase',
  renewal_bundle: 'renewal_bundle',
  client_invoice: 'manual',
};

// ─── one-time orders ───────────────────────────────────────────────────────

export interface StartOrderInput {
  workspaceId: Id;
  purpose: IntentPurpose;
  gateway: GatewayCode;
  currency: BillingCurrency;
  amountMinor: number;   // taxable
  taxMinor: number;
  subscriptionId?: Id;
  description: string;
  metadata?: Record<string, unknown>;
}

export async function startOrder(input: StartOrderInput): Promise<{ intent: IPaymentIntent; checkout: CheckoutDescriptor }> {
  const total = input.amountMinor + input.taxMinor;
  if (total < 100) throw new BillingError(422, 'AMOUNT_TOO_SMALL', 'Amount is too small to charge');
  const owner = await loadOwner(input.workspaceId);
  const intent = await PaymentIntent.create({
    workspaceId: input.workspaceId,
    ownerType: 'platform',
    purpose: input.purpose,
    subscriptionId: input.subscriptionId,
    metadata: input.metadata || {},
    currency: input.currency,
    amountMinor: input.amountMinor,
    taxMinor: input.taxMinor,
    totalMinor: total,
    gateway: input.gateway,
    idempotencyKey: `pi_${uuid()}`,
    expiresAt: new Date(Date.now() + 48 * 3600_000),
  });
  try {
    const { orderId, checkout } = await getAdapter(input.gateway).createOrder(resolveContext(input.gateway), {
      intentId: String(intent._id),
      amountMinor: total,
      currency: input.currency,
      description: input.description,
      customer: customerInfo(owner),
      returnUrl: appUrl(`/billing/return?gateway=${input.gateway}&intent=${intent._id}`),
    });
    intent.gatewayOrderId = orderId;
    intent.status = 'pending';
    intent.attempts.push({ at: new Date(), status: 'order_created', gatewayRef: orderId } as any);
    await intent.save();
    return { intent, checkout };
  } catch (err) {
    intent.status = 'failed';
    intent.attempts.push({ at: new Date(), status: 'create_failed', errorMessage: (err as Error).message } as any);
    await intent.save();
    throw err;
  }
}

// ─── attempts that did not capture ─────────────────────────────────────────

/** Store a failed (or still pending) attempt so payment history shows it. Never grants access. */
export async function recordAttempt(input: {
  workspaceId: Id; gateway: GatewayCode; payment: NormalizedPayment; purpose: BillingPaymentPurpose;
  intent?: IPaymentIntent | null; subscriptionId?: Id; status: 'failed' | 'pending';
}): Promise<IBillingPayment | null> {
  const n = input.intent ? input.intent.attempts.filter((a) => a.status === 'failed').length + 1 : 1;
  const key = input.payment.paymentId || `${input.status}:${input.intent?._id || input.subscriptionId}:${n}`;
  const set: Record<string, unknown> = {
    workspaceId: input.workspaceId,
    gateway: input.gateway,
    gatewayPaymentId: key,
    gatewayOrderId: input.payment.orderId || input.intent?.gatewayOrderId,
    purpose: input.purpose,
    subscriptionId: input.intent?.subscriptionId || input.subscriptionId,
    paymentIntentId: input.intent?._id,
    currency: input.payment.currency || input.intent?.currency || 'INR',
    amountMinor: input.payment.amountMinor ?? input.intent?.totalMinor ?? 0,
    method: input.payment.method,
    attempt: n,
  };
  if (input.status === 'failed') {
    set.failureCode = input.payment.errorCode;
    set.failureReason = input.payment.errorMessage;
    set.failedAt = new Date();
  }
  // Never downgrade a captured row.
  return BillingPayment.findOneAndUpdate(
    { gateway: input.gateway, gatewayPaymentId: key, status: { $in: ['pending', 'failed'] } },
    { $set: { ...set, status: input.status }, $setOnInsert: { paymentIndex: 0 } },
    { upsert: true, returnDocument: 'after' }
  ).catch((err) => {
    if ((err as { code?: number }).code === 11000) return null; // already captured under this id
    throw err;
  });
}

// ─── review ────────────────────────────────────────────────────────────────

/** Captured, but not what we expected: keep the money on record, open nothing, alert the SuperAdmin. */
async function markNeedsReview(input: FinalizeInput, gatewayPaymentId: string, reason: string): Promise<void> {
  const intent = input.intent;
  const workspaceId = input.workspaceId;
  await BillingPayment.findOneAndUpdate(
    { gateway: input.gateway, gatewayPaymentId },
    {
      $set: {
        workspaceId, gateway: input.gateway, gatewayPaymentId, gatewayOrderId: input.payment.orderId || intent?.gatewayOrderId,
        purpose: input.purpose || (intent ? PURPOSE_FOR_INTENT[intent.purpose] : 'manual'),
        status: 'captured', needsReview: true, reviewReason: reason,
        subscriptionId: intent?.subscriptionId || input.subscriptionId, paymentIntentId: intent?._id,
        currency: input.payment.currency || intent?.currency || 'INR',
        amountMinor: input.payment.amountMinor ?? 0, method: input.payment.method,
        paidAt: input.payment.paidAt || new Date(),
      },
      $setOnInsert: { paymentIndex: 0 },
    },
    { upsert: true }
  ).catch((err) => { if ((err as { code?: number }).code !== 11000) throw err; });
  if (intent) {
    await PaymentIntent.updateOne({ _id: intent._id, appliedAt: { $exists: false } }, {
      $set: { status: 'needs_review', reviewReason: reason, gatewayPaymentId },
      $push: { attempts: { at: new Date(), status: 'needs_review', gatewayRef: gatewayPaymentId, errorMessage: reason } },
    });
  }
  await audit({ workspaceId, actor: input.actor, action: 'payment.needs_review', targetType: 'BillingPayment', targetId: gatewayPaymentId, after: { reason, gateway: input.gateway, amountMinor: input.payment.amountMinor, currency: input.payment.currency, expected: intent ? { totalMinor: intent.totalMinor, currency: intent.currency, orderId: intent.gatewayOrderId } : undefined } });
  const { sendBillingAlert } = await import('./billingAlerts');
  await sendBillingAlert('Payment held for review', `Workspace ${workspaceId}: ${input.gateway} payment ${gatewayPaymentId} — ${reason}. Approve or refund it from SuperAdmin → Billing → Payments (needsReview).`);
  await notifyOwner(workspaceId, 'payment-reminder', 'We are checking your payment',
    'We received a payment that we need to check before your plan updates. Our team will confirm it shortly — no action is needed from you.');
}

/** Exact-match checks for a payment against its intent (plan §6.2 / §7). Returns the reason it fails, or null. */
export function verifyAgainstIntent(intent: Pick<IPaymentIntent, 'totalMinor' | 'currency' | 'gatewayOrderId'> & { _id?: unknown }, p: NormalizedPayment): string | null {
  if (p.amountMinor === undefined || p.amountMinor === null) return 'captured amount unknown';
  if (p.merchantRef && intent._id && p.merchantRef !== String(intent._id)) return `payment reference ${p.merchantRef} ≠ intent ${intent._id}`;
  if (p.amountMinor !== intent.totalMinor) return `amount ${p.amountMinor} ≠ expected ${intent.totalMinor}`;
  if (p.currency && String(p.currency).toUpperCase() !== String(intent.currency).toUpperCase()) return `currency ${p.currency} ≠ expected ${intent.currency}`;
  if (intent.gatewayOrderId && p.orderId && p.orderId !== intent.gatewayOrderId) return `order ${p.orderId} ≠ expected ${intent.gatewayOrderId}`;
  return null;
}

// ─── finalisation ──────────────────────────────────────────────────────────

export interface FinalizeInput {
  workspaceId: Id;
  gateway: GatewayCode;
  payment: NormalizedPayment;
  intent?: IPaymentIntent | null;
  /** Intent-less payments (gateway-run subscription charges, manual): */
  subscriptionId?: Id;
  purpose?: BillingPaymentPurpose;
  ns?: NormalizedSubscription;
  manual?: { periodStart?: Date; periodEnd?: Date };
  actor: string;
  /** SuperAdmin approved a reviewed payment: skip the amount check. Reconcile finishing a half-applied one. */
  skipAmountCheck?: boolean;
}

export interface FinalizeResult {
  applied: boolean;
  duplicate?: boolean;
  needsReview?: string;
  payment?: IBillingPayment;
}

export async function finalizePayment(input: FinalizeInput): Promise<FinalizeResult> {
  const p = input.payment;
  const intent = input.intent || null;
  const gatewayPaymentId = p.paymentId || (intent ? (intent.gatewayPaymentId && !intent.gatewayPaymentId.includes('|') ? intent.gatewayPaymentId : `order:${intent.gatewayOrderId || intent._id}`) : '');
  if (!gatewayPaymentId) throw new Error('finalizePayment needs a payment id');
  const purpose: BillingPaymentPurpose = input.purpose || (intent ? PURPOSE_FOR_INTENT[intent.purpose] : 'subscription_charge');

  if (intent && !input.skipAmountCheck) {
    if (intent.appliedAt) return { applied: false, duplicate: true };
    if (intent.status === 'cancelled' || intent.status === 'expired') {
      // Paid on a checkout we had already replaced or that ran out (another tab, a newer order …).
      const why = `payment captured on a ${intent.status} checkout`;
      await markNeedsReview(input, gatewayPaymentId, why);
      return { applied: false, needsReview: why };
    }
    const bad = verifyAgainstIntent(intent, p);
    if (bad) { await markNeedsReview(input, gatewayPaymentId, bad); return { applied: false, needsReview: bad }; }
    if (String(intent.workspaceId) !== String(input.workspaceId)) {
      await markNeedsReview(input, gatewayPaymentId, 'payment belongs to a different workspace than its intent');
      return { applied: false, needsReview: 'workspace mismatch' };
    }
  }

  const owner = await loadOwner(input.workspaceId);
  const seller = await getSellerProfile();
  const currency = p.currency || intent?.currency || 'INR';
  // GST follows what the customer was charged: an intent with tax → domestic supply (CGST+SGST or IGST).
  // No tax → the supply type still follows the BUYER: a buyer abroad is an export of services, but an
  // Indian buyer of a GST-excluded item (an add-on left un-ticked for GST in the admin console) is a
  // domestic supply with zero tax — never an "export". Without an intent (gateway-run / legacy) the v2
  // rule applies: INR = GST.
  // No intent (gateway-run PayPal charge, manual payment): GST as priced on the subscription's snapshot,
  // else by the buyer's billing country (gstFor) — the same rule the SuperAdmin set_plan prices with.
  let charged = intent ? intent.taxMinor > 0 : gstFor(owner, currency as BillingCurrency);
  if (!intent && input.subscriptionId) {
    const subForTax = await Subscription.findById(input.subscriptionId).select('priceSnapshot currency').lean();
    if (subForTax?.priceSnapshot) charged = snapshotGst(subForTax.priceSnapshot as any);
  }
  const byBuyer = supplyTypeFor(seller.stateCode, buyerDetails(owner));
  const supply = charged ? (byBuyer === 'export' ? 'inter' : byBuyer) : byBuyer;
  const amountMinor = p.amountMinor ?? intent?.totalMinor ?? 0;
  const split = splitPaid(amountMinor, supply, charged);
  const paidAt = p.paidAt || new Date();

  let effect: EffectResult | null = null;
  let paymentDoc: IBillingPayment | null = null;
  try {
    const done = await inTransaction(async (session: ClientSession | undefined) => {
      const s = session || null;
      if (intent) {
        const fresh = await PaymentIntent.findById(intent._id).session(s);
        if (fresh?.appliedAt) return 'duplicate' as const;
      }
      let pay = await BillingPayment.findOne({ gateway: input.gateway, gatewayPaymentId }).session(s);
      if (pay?.appliedAt) return 'duplicate' as const;
      if (pay?.needsReview && !input.skipAmountCheck) return 'duplicate' as const;
      // Captured but not applied: only the reconcile job / a SuperAdmin approval may finish it.
      if (pay && pay.status === 'captured' && !input.skipAmountCheck) return 'duplicate' as const;
      if (pay && pay.status !== 'captured') {
        // Claim an earlier pending / failed attempt row atomically (matters when running without transactions).
        const claimed = await BillingPayment.findOneAndUpdate({ _id: pay._id, status: pay.status }, { $set: { status: 'captured' } }, { returnDocument: 'after', session });
        if (!claimed) return 'duplicate' as const;
        pay = claimed;
      }

      // Add-ons take no number (see commissionRules.ts): they must not use up the partner's recurring payments.
      const paymentIndex = paymentIndexFor(purpose, await BillingPayment.countDocuments({ workspaceId: input.workspaceId, paymentIndex: { $gt: 0 } }).session(s));
      const base = {
        workspaceId: input.workspaceId,
        gateway: input.gateway,
        gatewayPaymentId,
        gatewayOrderId: p.orderId || intent?.gatewayOrderId,
        purpose,
        status: 'captured' as const,
        method: p.method,
        paymentIntentId: intent?._id,
        currency,
        amountMinor,
        taxableMinor: split.taxableMinor,
        cgstMinor: split.cgstMinor,
        sgstMinor: split.sgstMinor,
        igstMinor: split.igstMinor,
        supplyType: split.supplyType,
        netAmount: split.taxableMinor / 100,
        paymentIndex,
        paidAt,
        needsReview: false,
      };
      if (pay) pay.set(base); else pay = new BillingPayment(base);
      await pay.save({ session }); // the unique index makes this the claim

      effect = await applyPaymentEffect({
        workspaceId: input.workspaceId, gateway: input.gateway, purpose, intent, subscriptionId: input.subscriptionId,
        payment: p, paidAt, paymentIndex, actor: input.actor, ns: input.ns, manual: input.manual,
      }, session);

      pay.subscriptionId = effect.subscription?._id as any || intent?.subscriptionId || (input.subscriptionId as any);
      pay.gatewaySubscriptionId = effect.subscription?.gatewaySubscriptionId;
      pay.planCode = effect.planCode;
      pay.periodStart = effect.periodStart;
      pay.periodEnd = effect.periodEnd;
      pay.appliedAt = new Date();
      await pay.save({ session });

      if (effect.couponRedemptionId) {
        const ok = await redeemCoupon(effect.couponRedemptionId, { billingPaymentId: pay._id, discountMinor: effect.discountMinor }, session);
        // A discount was given but the coupon can't be used up (already used, or its limit ran out): a person decides.
        if (!ok && Number(effect.discountMinor) > 0 && !input.skipAmountCheck) throw new NeedsReviewError('discount applied but the coupon could not be redeemed (already used or exhausted)');
        // Record the discount on the payment, so the invoice can show it. netAmount (the referral
        // commission base) is already the amount received after the discount, excluding GST.
        if (Number(effect.discountMinor) > 0) {
          const red = await CouponRedemption.findById(effect.couponRedemptionId).select('code').session(s);
          pay.discountMinor = Math.round(Number(effect.discountMinor));
          pay.couponCode = red?.code;
          pay.couponRedemptionId = effect.couponRedemptionId as any;
        }
      }

      const invoice = pay.legacy ? null : await issueInvoiceRecord(pay, { session, description: effect.description, lines: effect.lines });
      if (invoice) {
        pay.billingInvoiceId = invoice._id as any;
        await enqueueOutbox({ type: 'invoice_pdf', dedupeKey: `invoice_pdf:${invoice._id}`, workspaceId: input.workspaceId, payload: { invoiceId: String(invoice._id) } }, session);
      }

      if (intent) {
        await PaymentIntent.updateOne({ _id: intent._id }, {
          $set: { status: 'succeeded', succeededAt: paidAt, gatewayPaymentId, appliedAt: new Date() },
          $push: { attempts: { at: new Date(), status: 'captured', gatewayRef: gatewayPaymentId } },
        }, { session });
      }

      // Cubigent Partner commission (unchanged contract; ids stay stable per gateway payment).
      // Usage add-ons earn the partner nothing: no message is sent for them (commissionRules.ts).
      const paidEvent = invoicePaidPartnerEvent({
        purpose,
        workspaceId: String(input.workspaceId),
        gatewayPaymentId,
        planCode: pay.planCode,
        invoiceId: String(invoice?._id || pay.gatewayOrderId || gatewayPaymentId),
        subscriptionId: pay.gatewaySubscriptionId || (pay.subscriptionId ? String(pay.subscriptionId) : undefined),
        netAmount: pay.netAmount,
        currency: pay.currency,
        paidAt,
        paymentIndex,
        billingType: effect.subscription?.billingType,
        termMonths: effect.subscription?.termMonths,
      });
      if (paidEvent) await enqueuePartnerEvent(paidEvent, session);
      for (const ev of effect.partner) await enqueuePartnerEvent({ ...ev, workspaceId: input.workspaceId }, session);
      for (const [i, n] of effect.notify.entries()) {
        await enqueueOutbox({ type: 'notify_owner', dedupeKey: `notify:${gatewayPaymentId}:${n.event}:${i}`, workspaceId: input.workspaceId, payload: n as any }, session);
      }
      await pay.save({ session });
      paymentDoc = pay;
      return 'applied' as const;
    });
    if (done === 'duplicate') return { applied: false, duplicate: true };
  } catch (err) {
    if (err instanceof NeedsReviewError) {
      await markNeedsReview(input, gatewayPaymentId, err.reason);
      return { applied: false, needsReview: err.reason };
    }
    if ((err as { code?: number }).code === 11000) {
      const kp = (err as { keyPattern?: Record<string, unknown> }).keyPattern || {};
      if ('gatewayPaymentId' in kp || 'billingPaymentId' in kp) return { applied: false, duplicate: true }; // a concurrent finaliser won
      // Any other unique index (one live / one scheduled plan per workspace …): the money is real, a person decides.
      const why = `could not apply: conflicting ${Object.keys(kp).join('+') || 'unique'} constraint`;
      await markNeedsReview(input, gatewayPaymentId, why);
      return { applied: false, needsReview: why };
    }
    throw err;
  }

  // ── after commit ──
  const eff = effect as EffectResult | null;
  for (const step of eff?.afterCommit || []) await step().catch((e) => console.error('[billing] after-commit step failed', e));
  await refreshBillingCache(input.workspaceId).catch((e) => console.error('[billing] cache refresh failed', e));
  void dispatchWorkspace(new mongoose.Types.ObjectId(String(input.workspaceId)));
  kickOutbox();
  return { applied: true, payment: paymentDoc || undefined };
}

// ─── intents ───────────────────────────────────────────────────────────────

/** Apply what the gateway says about an intent's payment: captured → finalise; failed → record + react. */
export async function confirmIntent(intent: IPaymentIntent, p: NormalizedPayment, opts: { actor?: string; force?: boolean } = {}): Promise<void> {
  const actor = opts.actor || `gateway:${intent.gateway}`;
  if (p.status === 'failed') {
    if (intent.status === 'succeeded' || intent.status === 'needs_review') return;
    await recordAttempt({ workspaceId: intent.workspaceId, gateway: intent.gateway, payment: p, purpose: PURPOSE_FOR_INTENT[intent.purpose], intent, status: 'failed' });
    const updated = await PaymentIntent.findOneAndUpdate(
      { _id: intent._id, status: { $in: ['created', 'pending', 'failed'] } },
      { $set: { status: 'failed' }, $push: { attempts: { at: new Date(), status: 'failed', gatewayRef: p.paymentId, errorCode: p.errorCode, errorMessage: p.errorMessage } } },
      { returnDocument: 'after' }
    );
    // Our engine reacts to a failed monthly charge (past due, retries) — once per intent.
    if (updated && intent.status !== 'failed' && intent.purpose === 'recurring_charge') {
      const { onRecurringChargeFailed } = await import('./recurringEngine');
      await onRecurringChargeFailed(updated, p);
    }
    return;
  }
  if (p.status !== 'succeeded') return;
  if (intent.status === 'needs_review' && !opts.force) return;
  await finalizePayment({ workspaceId: intent.workspaceId, gateway: intent.gateway, payment: p, intent, actor, skipAmountCheck: opts.force && intent.status === 'needs_review' });
}

/** Re-read an intent's payment from the gateway (captures PayPal orders) and apply the result. */
export async function refreshIntent(intent: IPaymentIntent): Promise<IPaymentIntent> {
  if (intent.appliedAt || intent.status === 'needs_review') return intent;
  const adapter = getAdapter(intent.gateway);
  const ctx = resolveContext(intent.gateway);
  let p: NormalizedPayment | null = null;
  if (intent.gatewayOrderId) p = await adapter.fetchOrder(ctx, intent.gatewayOrderId);
  else if (intent.gatewayPaymentId) p = await adapter.fetchPayment(ctx, intent.gatewayPaymentId);
  if (p) await confirmIntent(intent, { ...p, orderId: p.orderId || intent.gatewayOrderId }, { actor: 'reconcile' });
  return (await PaymentIntent.findById(intent._id))!;
}

async function findIntent(gateway: GatewayCode, reference?: string, orderId?: string, merchantRef?: string): Promise<IPaymentIntent | null> {
  if (orderId) {
    const byOrder = await PaymentIntent.findOne({ gateway, gatewayOrderId: orderId });
    if (byOrder) return byOrder;
  }
  for (const ref of [reference, merchantRef]) {
    if (ref && mongoose.Types.ObjectId.isValid(ref)) {
      const byId = await PaymentIntent.findOne({ _id: ref, gateway });
      if (byId) return byId;
    }
  }
  return null;
}

/** SuperAdmin approves a payment held for review: apply it as if it had matched. */
export async function approveReviewedPayment(paymentId: Id, actor: string): Promise<FinalizeResult> {
  const pay = await BillingPayment.findById(paymentId);
  if (!pay || !pay.needsReview) throw new BillingError(404, 'NOT_IN_REVIEW', 'This payment is not waiting for review');
  const intent = pay.paymentIntentId ? await PaymentIntent.findById(pay.paymentIntentId) : null;
  const result = await finalizePayment({
    workspaceId: pay.workspaceId, gateway: pay.gateway, intent, subscriptionId: pay.subscriptionId,
    purpose: pay.purpose, actor, skipAmountCheck: true,
    payment: { paymentId: pay.gatewayPaymentId, orderId: pay.gatewayOrderId, status: 'succeeded', amountMinor: pay.amountMinor, currency: pay.currency, paidAt: pay.paidAt, method: pay.method },
  });
  await audit({ workspaceId: pay.workspaceId, actor, action: 'payment.review_approved', targetType: 'BillingPayment', targetId: String(pay._id), after: result });
  return result;
}

// ─── refunds & disputes ────────────────────────────────────────────────────

export async function recordRefund(gateway: GatewayCode, refund: { refundId: string; paymentId: string; amountMinor: number }, reason?: string): Promise<void> {
  const payment = await BillingPayment.findOne({ gateway, gatewayPaymentId: refund.paymentId });
  if (!payment) return; // not one of ours (e.g. a refund on something else in the same account)
  const updated = await BillingPayment.findOneAndUpdate(
    { _id: payment._id, 'refunds.refundId': { $ne: refund.refundId } },
    { $push: { refunds: { refundId: refund.refundId, amountMinor: refund.amountMinor, at: new Date() } }, $inc: { refundedMinor: refund.amountMinor } },
    { returnDocument: 'after' }
  );
  if (!updated) return; // already recorded
  await BillingPayment.updateOne({ _id: payment._id }, { $set: { status: (updated.refundedMinor || 0) >= updated.amountMinor ? 'refunded' : 'partially_refunded' } });

  try { await issueCreditNote(payment._id, { refundId: refund.refundId, amountMinor: refund.amountMinor, reason }); }
  catch (err) { console.error('[billing] credit note failed', err); }

  // An add-on payment never earned a commission, so there is nothing to reverse at the partner service.
  if (isCommissionable(payment.purpose)) {
    const netRefund = Math.min(splitPaid(refund.amountMinor, payment.supplyType, hasGst(payment)).taxableMinor / 100, payment.netAmount);
    await enqueuePartnerEvent({
      eventId: `refund:${refund.refundId}`,
      workspaceId: payment.workspaceId,
      type: 'payment.refunded',
      data: { orgCode: String(payment.workspaceId), paymentId: payment.gatewayPaymentId, refundId: refund.refundId, refundAmount: netRefund, currency: payment.currency },
    }).catch((err) => console.error('[billing] partner event failed', err));
    void dispatchWorkspace(payment.workspaceId);
  }

  // A refund request waiting on this payment is now done.
  const RefundRequest = (await import('../../models/RefundRequest')).default;
  await RefundRequest.updateMany({ paymentId: payment._id, status: 'approved' }, { $set: { status: 'refunded', refundId: refund.refundId, refundedMinor: refund.amountMinor } });

  await notifyOwner(payment.workspaceId, 'refund-issued', 'Refund issued',
    `${money(refund.amountMinor, payment.currency)} has been refunded. A credit note is available on the Billing page.`);
}

export async function recordDispute(gateway: GatewayCode, dispute: { id: string; paymentId: string; amountMinor?: number }, lost: boolean): Promise<void> {
  const payment = await BillingPayment.findOne({ gateway, gatewayPaymentId: dispute.paymentId });
  if (!payment) return;
  await BillingPayment.updateOne({ _id: payment._id }, { $set: { disputed: true, status: 'disputed' } });
  await audit({ workspaceId: payment.workspaceId, actor: `webhook:${gateway}`, action: lost ? 'payment.dispute_lost' : 'payment.dispute_opened', targetType: 'BillingPayment', targetId: String(payment._id), after: dispute });
  if (lost && isCommissionable(payment.purpose)) {
    await enqueuePartnerEvent({
      eventId: `dispute:${dispute.id}`,
      workspaceId: payment.workspaceId,
      type: 'chargeback.created',
      data: {
        orgCode: String(payment.workspaceId), paymentId: payment.gatewayPaymentId, refundId: dispute.id,
        amount: Math.min(splitPaid(dispute.amountMinor ?? payment.amountMinor, payment.supplyType, hasGst(payment)).taxableMinor / 100, payment.netAmount),
      },
    }).catch((err) => console.error('[billing] partner event failed', err));
    void dispatchWorkspace(payment.workspaceId);
  }
  // SuperAdmin decides on access — no automatic suspension.
  console.warn(`[billing] dispute ${lost ? 'LOST' : 'opened'} on ${gateway} payment ${dispute.paymentId} (workspace ${payment.workspaceId})`);
}

/** SuperAdmin refund. The ledger is updated when the gateway confirms (webhook), or right away if it already did. */
export async function refundPayment(paymentId: Id, amountMinor: number, reason: string, actor: string) {
  const payment = await BillingPayment.findById(paymentId);
  if (!payment) throw new BillingError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
  if (!['captured', 'partially_refunded', 'disputed'].includes(payment.status)) {
    throw new BillingError(422, 'NOT_REFUNDABLE', `A ${payment.status} payment can't be refunded`);
  }
  const refundable = payment.amountMinor - (payment.refundedMinor || 0);
  if (!(amountMinor > 0) || amountMinor > refundable) {
    throw new BillingError(422, 'INVALID_REFUND_AMOUNT', `Refund must be between 1 and ${refundable} (minor units)`, { refundable });
  }
  const adapter = getAdapter(payment.gateway);
  if (amountMinor < refundable && !adapter.capabilities.partialRefunds) {
    throw new BillingError(422, 'PARTIAL_REFUND_UNSUPPORTED', `${payment.gateway} only supports full refunds`);
  }
  const refund = await adapter.refund(resolveContext(payment.gateway), {
    paymentId: payment.gatewayPaymentId,
    amountMinor,
    currency: payment.currency,
    reason,
    idempotencyKey: `rf_${payment._id}_${(payment.refunds?.length || 0) + 1}`,
    orderId: payment.purpose === 'subscription_charge' ? undefined : payment.gatewayOrderId,
    subscriptionId: payment.gatewaySubscriptionId,
  });
  await audit({ workspaceId: payment.workspaceId, actor, action: 'payment.refund', targetType: 'BillingPayment', targetId: String(payment._id), after: { amountMinor, reason, refund } });
  if (refund.status === 'succeeded') await recordRefund(payment.gateway, { refundId: refund.refundId, paymentId: payment.gatewayPaymentId, amountMinor: refund.amountMinor }, reason);
  return refund;
}

// ─── webhook dispatcher ────────────────────────────────────────────────────

/** Apply one normalised gateway event. Idempotent: replaying an event changes nothing. Returns false if ignored. */
export async function applyEvent(gateway: GatewayCode, event: GatewayEvent): Promise<boolean> {
  switch (event.type) {
    case 'mandate.active':
    case 'mandate.failed':
    case 'mandate.cancelled': {
      const { handleMandateEvent } = await import('./recurringEngine');
      return handleMandateEvent(gateway, event);
    }
    case 'subscription.authorised':
    case 'subscription.activated':
    case 'subscription.charged':
    case 'subscription.charge_failed':
    case 'subscription.halted':
    case 'subscription.cancelled':
    case 'subscription.updated': {
      // Cashfree on-demand mandates report through subscription events: charges carry our intent id.
      if ((event.type === 'subscription.charged' || event.type === 'subscription.charge_failed') && event.payment?.merchantRef) {
        const intent = await findIntent(gateway, undefined, undefined, event.payment.merchantRef);
        if (intent) { await confirmIntent(intent, event.payment, { actor: `webhook:${gateway}` }); return true; }
      }
      const { handleMandateSubscriptionEvent } = await import('./recurringEngine');
      if (await handleMandateSubscriptionEvent(gateway, event)) return true;
      const { handleSubscriptionEvent } = await import('./subscriptionService');
      return handleSubscriptionEvent(gateway, event);
    }
    case 'payment.succeeded':
    case 'payment.failed':
    case 'order.approved': {
      const intent = await findIntent(gateway, event.reference, event.payment?.orderId, event.payment?.merchantRef);
      if (!intent) return false;
      if (event.type === 'order.approved') { await refreshIntent(intent); return true; }
      await confirmIntent(intent, event.payment!, { actor: `webhook:${gateway}` });
      return true;
    }
    case 'refund.succeeded':
      if (event.refund) { await recordRefund(gateway, event.refund); return true; }
      return false;
    case 'refund.failed':
      if (event.refund) {
        console.warn(`[billing] refund ${event.refund.refundId} FAILED on ${gateway}`);
        const pay = await BillingPayment.findOne({ gateway, gatewayPaymentId: event.refund.paymentId }).select('_id').lean();
        if (pay) {
          const RefundRequest = (await import('../../models/RefundRequest')).default;
          await RefundRequest.updateMany({ paymentId: pay._id, status: 'approved' }, { $set: { status: 'failed' } });
        }
      }
      return !!event.refund;
    case 'dispute.opened':
    case 'dispute.lost':
      if (event.dispute) { await recordDispute(gateway, event.dispute, event.type === 'dispute.lost'); return true; }
      return false;
    default:
      return false;
  }
}

export { Subscription };
