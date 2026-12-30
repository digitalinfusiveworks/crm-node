/**
 * Extra purchases: seats and modules bought on top of a running plan, each with its OWN term (1, 12, 24 or 36
 * months), payment, invoice and end date. The main plan is not touched; the workspace's seats and modules are
 * the main plan plus every extra that is still running (services/extraPool.ts).
 *
 *   GET  /api/billing/purchases          the pool: main plan, extras, usage add-ons, and what they add up to
 *   POST /api/billing/extra/quote        price seats + modules at every term (nothing created)
 *   POST /api/billing/extra/orders       price on the server → PaymentIntent → gateway order
 *   verify-order / webhook               (existing) → finalizePayment → paymentEffects.extraPurchase
 *
 * The browser names seats, modules and term; the amount is always worked out here. An extra never renews by itself:
 * reminders go out before it ends, and buying again is a new purchase.
 */
import mongoose from 'mongoose';
import PaymentIntent from '../../models/PaymentIntent';
import ExtraPurchase from '../../models/ExtraPurchase';
import UsageAddOn from '../../models/UsageAddOn';
import { productName } from '../../config/payments';
import { BillingCurrency } from '../../config/plans';
import { getEntitlements, invalidateEntitlements } from '../entitlementService';
import { eligibleGateways, gatewayChoices } from './gatewayRegistry';
import { demoPaymentsEnabled } from '../../config/payments';
import { quotePurchase, termOptions, QuoteResult } from './catalogService';
import Subscription from '../../models/Subscription';
import { snapshotFromQuote, liveSubscription, liveExtras, assertGatewayAllowed, mandateMaxFor } from './subscriptionCommon';
import { getAdapter } from './gatewayRegistry';
import { resolveContext } from './credentials';
import { monthlyChargeFor, taxFor } from './pricing';
import { appUrl } from '../../config/payments';
import { ensureMultiSubscriptionIndex } from './faultMigrations';
import { describeSnapshot } from './paymentEffects';
import { startOrder } from './paymentService';
import { blockedReason } from './addOnService';
import { BillingError, loadOwner, billingCurrencyFor, gstFor, missingBuyerFields, notifyOwner, audit, day, customerInfo } from './billingSupport';

type Id = string | mongoose.Types.ObjectId;

/** Terms an extra purchase can be bought for. 1 = one month, paid once (no auto-renew). */
export const EXTRA_TERMS = [1, 12, 24, 36] as const;

/**
 * While a plan is running, extra seats / modules can't be their own purchase with their own dates. They are added to
 * the plan (POST /api/billing/change-plan): prorated for the time left, and they end or renew with the plan.
 */
export async function separatePurchaseBlock(workspaceId: Id): Promise<{ code: string; message: string } | null> {
  const main = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  return main ? { code: 'USE_PLAN_UPGRADE', message: 'Add seats or modules to your current plan. You pay only for the time left, and they end with your plan.' } : null;
}

export interface ExtraInput { seats?: unknown; modules?: unknown; termMonths?: unknown; currency?: unknown; gateway?: unknown }

async function context(workspaceId: Id, input: ExtraInput) {
  const owner = await loadOwner(workspaceId);
  const sub = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  const currency = (sub?.currency as BillingCurrency) || billingCurrencyFor(owner, input.currency);
  if (sub && input.currency && String(input.currency).toUpperCase() !== currency) {
    throw new BillingError(409, 'CURRENCY_LOCKED', `This workspace is billed in ${currency}.`, { billingCurrency: currency });
  }
  return { owner, currency, gst: gstFor(owner, currency) };
}

function termOf(raw: unknown): number {
  const n = Number(raw ?? 12);
  if (!Number.isInteger(n) || n < 1 || n > 120) throw new BillingError(422, 'INVALID_TERM', 'Choose one of the durations on offer'); // which ones are on sale is checked when the purchase is priced
  return n;
}

async function priceExtra(workspaceId: Id, input: ExtraInput): Promise<QuoteResult & { currency: BillingCurrency; gst: boolean }> {
  const { currency, gst } = await context(workspaceId, input);
  const r = await quotePurchase(workspaceId, {
    tierCode: 'base', modules: Array.isArray(input.modules) ? input.modules as string[] : [], seats: input.seats, billingType: 'prepaid',
    termMonths: termOf(input.termMonths), currency, gst, extra: true,
  });
  return { ...r, currency, gst };
}

/** The monthly flavour of the same purchase: priced for one month, charged every month by auto-pay. */
async function priceExtraMonthly(workspaceId: Id, input: ExtraInput): Promise<QuoteResult & { currency: BillingCurrency; gst: boolean }> {
  const { currency, gst } = await context(workspaceId, input);
  const r = await quotePurchase(workspaceId, {
    tierCode: 'base', modules: Array.isArray(input.modules) ? input.modules as string[] : [], seats: input.seats, billingType: 'recurring',
    currency, gst, extra: true,
  });
  return { ...r, currency, gst };
}

// POST /api/billing/extra/quote
export async function quoteExtra(workspaceId: Id, input: ExtraInput) {
  const blocked = (await blockedReason(workspaceId)) ?? (await separatePurchaseBlock(workspaceId));
  const r = await priceExtra(workspaceId, input);
  const ent = await getEntitlements(workspaceId);
  const owned = ent.modules;
  const ends = new Date();
  ends.setUTCMonth(ends.getUTCMonth() + r.quote.termMonths);
  return {
    eligible: !blocked, reason: blocked,
    currency: r.currency, gst: r.gst, termMonths: r.quote.termMonths,
    autoRenews: r.quote.termMonths === 1,
    seats: r.seats, modules: r.modules, alreadyOwned: r.modules.filter((m) => owned.includes(m)),
    quote: r.quote, lines: r.lines,
    // The same seats and modules at every term, for the term picker.
    terms: await termOptions(r),
    endsAt: ends,
  };
}

// POST /api/billing/extra/orders
export async function startExtraOrder(workspaceId: Id, actor: string, input: ExtraInput) {
  if (Number(input.termMonths) === 1) throw new BillingError(422, 'INVALID_TERM', 'A monthly purchase renews by auto-pay — use the monthly checkout (POST /api/billing/extra/subscriptions).');
  const blocked = (await blockedReason(workspaceId)) ?? (await separatePurchaseBlock(workspaceId));
  if (blocked) throw new BillingError(409, blocked.code, blocked.message);
  const owner = await loadOwner(workspaceId);
  const missing = missingBuyerFields(owner);
  if (missing.length) throw new BillingError(422, 'BILLING_DETAILS_INCOMPLETE', 'Add your billing details before buying', { missing });

  const r = await priceExtra(workspaceId, input);
  const options = await eligibleGateways(r.currency);
  const requested = input.gateway ? String(input.gateway) : (options.find((o) => o.isDefault) || options[0])?.code;
  if (!requested) throw new BillingError(503, 'NO_GATEWAY', 'Payments are temporarily unavailable. Please try again shortly');
  const gateway = await assertGatewayAllowed(r.currency, requested);

  const snapshot = snapshotFromQuote(r.quote, {});
  // One open extra order at a time: starting another replaces it.
  await PaymentIntent.updateMany({ workspaceId, purpose: 'extra_purchase', status: { $in: ['created', 'pending'] } }, { $set: { status: 'cancelled' } });
  const { intent, checkout } = await startOrder({
    workspaceId, purpose: 'extra_purchase', gateway, currency: r.currency,
    amountMinor: r.quote.taxableMinor, taxMinor: r.quote.taxMinor,
    description: `${productName()} additional ${describeSnapshot(snapshot)} — ${r.quote.termMonths} ${r.quote.termMonths === 1 ? 'month' : 'months'}`,
    metadata: { snapshot, termMonths: r.quote.termMonths, seats: r.seats, modules: r.modules },
  });
  await audit({ workspaceId, actor, action: 'extra.order_started', targetType: 'PaymentIntent', targetId: String(intent._id), after: { seats: r.seats, modules: r.modules, termMonths: r.quote.termMonths, gateway, totalMinor: r.quote.totalMinor } });
  return { intentId: String(intent._id), quote: r.quote, lines: r.lines, termMonths: r.quote.termMonths, checkoutSession: checkout };
}

export interface StartExtraMonthlyInput extends ExtraInput { mandateMethod?: unknown }

/**
 * POST /api/billing/extra/subscriptions — extra seats + modules billed MONTHLY on their own auto-pay mandate.
 * A full subscription of its own (isExtra), so the existing engine does the rest: pre-debit notice, monthly charge,
 * invoice, retries, grace, expiry and cancel. No trial and no coupon; the first month is charged as soon as auto-pay is
 * authorised. Only gateways that can debit on our schedule (Razorpay / Cashfree) can run it.
 */
export async function startExtraMonthly(workspaceId: Id, actor: string, input: StartExtraMonthlyInput) {
  const blocked = (await blockedReason(workspaceId)) ?? (await separatePurchaseBlock(workspaceId));
  if (blocked) throw new BillingError(409, blocked.code, blocked.message);
  const owner = await loadOwner(workspaceId);
  const missing = missingBuyerFields(owner);
  if (missing.length) throw new BillingError(422, 'BILLING_DETAILS_INCOMPLETE', 'Add your billing details before buying', { missing });

  const r = await priceExtraMonthly(workspaceId, input);
  const options = await eligibleGateways(r.currency);
  const requested = input.gateway ? String(input.gateway) : (options.find((o) => o.isDefault && getAdapter(o.code).capabilities.merchantInitiatedRecurring) || options.find((o) => getAdapter(o.code).capabilities.merchantInitiatedRecurring))?.code;
  if (!requested) throw new BillingError(422, 'GATEWAY_NOT_AVAILABLE', 'Monthly extra seats need Razorpay or Cashfree auto-pay. Choose a 12, 24 or 36 month term instead.');
  const gateway = await assertGatewayAllowed(r.currency, requested);
  const adapter = getAdapter(gateway);
  if (!adapter.capabilities.merchantInitiatedRecurring) throw new BillingError(422, 'GATEWAY_NOT_AVAILABLE', 'Monthly extra seats need Razorpay or Cashfree auto-pay. Choose a 12, 24 or 36 month term instead.');

  await ensureMultiSubscriptionIndex();
  // An unfinished monthly-extra checkout of this workspace is replaced by this one.
  await Subscription.updateMany({ workspaceId, isExtra: true, status: 'incomplete' }, { $set: { status: 'cancelled', cancelReason: 'checkout_abandoned', endedAt: new Date() } });

  const snapshot = snapshotFromQuote(r.quote, {});
  const recurring = r.quote.recurring || taxFor(r.quote.monthlyMinor, r.gst);
  const maxAmountMinor = mandateMaxFor(r.quote.monthlyMinor, r.gst);
  const now = new Date();
  const method = input.mandateMethod ? String(input.mandateMethod) : undefined;
  const sub = new Subscription({
    workspaceId, isExtra: true, billingType: 'recurring', engine: 'ours', planCode: 'base', modules: r.modules, seats: r.seats, termMonths: 1,
    priceSnapshot: snapshot, interval: 'month', currency: r.currency,
    amountMinor: recurring.taxableMinor, taxMinor: recurring.taxMinor, totalMinor: recurring.totalMinor,
    gateway, status: 'incomplete', couponPending: false,
    mandate: { gateway, status: 'pending', maxAmountMinor, method },
    renewalMode: 'auto',
    history: [{ at: now, to: 'incomplete', reason: 'extra_checkout_started', actor }],
  });
  sub.extraKey = String(sub._id);
  try { await sub.save(); } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new BillingError(409, 'CHECKOUT_IN_PROGRESS', 'A checkout is already in progress — try again in a moment');
    throw err;
  }
  try {
    const { mandate, checkout } = await adapter.createMandate(resolveContext(gateway), {
      customer: customerInfo(owner), reference: String(sub._id), currency: r.currency, maxAmountMinor, method,
      description: `${productName()} additional ${describeSnapshot(snapshot)} — monthly auto-pay`,
      returnUrl: appUrl(`/billing/return?gateway=${gateway}&subscription=${sub._id}`),
      firstChargeAt: now,
    });
    sub.mandate = { gateway, reference: mandate.reference, customerId: mandate.customerId, method: mandate.method || method, maxAmountMinor, status: 'pending', createdAt: now } as any;
    await sub.save();
    await audit({ workspaceId, actor, action: 'extra.monthly_started', targetType: 'Subscription', targetId: String(sub._id), after: { seats: r.seats, modules: r.modules, gateway } });
    const firstCharge = monthlyChargeFor(r.quote.monthlyMinor, r.gst, 0);
    return {
      subscriptionId: String(sub._id), status: sub.status, billingType: 'recurring' as const, termMonths: 1,
      quote: r.quote, lines: r.lines, firstCharge: { ...firstCharge, currency: r.currency, at: now },
      mandate: { maxAmountMinor, currency: r.currency, method: sub.mandate?.method }, checkoutSession: checkout,
    };
  } catch (err) {
    sub.status = 'cancelled'; sub.cancelReason = 'checkout_failed'; sub.endedAt = new Date();
    await sub.save().catch(() => undefined);
    throw err;
  }
}

/** A monthly extra, shaped like the prepaid ones, plus what the customer can do with it. */
function monthlyRow(m: any, now: Date) {
  const live = ['trialing', 'active', 'past_due'].includes(m.status);
  const status = !live ? 'expired' : m.status === 'past_due' ? 'past_due' : m.cancelAtPeriodEnd ? 'ending' : 'active';
  return {
    id: String(m._id), kind: 'seats_modules', status, billingType: 'recurring', termMonths: 1, seats: m.seats || 0, modules: m.modules || [],
    startsAt: m.currentPeriodStart || m.createdAt, endsAt: live ? m.currentPeriodEnd : (m.endedAt || m.currentPeriodEnd),
    nextChargeAt: live && !m.cancelAtPeriodEnd ? m.nextChargeAt : undefined, autoRenews: live && !m.cancelAtPeriodEnd,
    currency: m.currency, amountMinor: m.amountMinor, taxMinor: m.taxMinor, totalMinor: m.totalMinor,
    canCancel: live && !m.cancelAtPeriodEnd && m.status !== 'past_due', canReactivate: live && !!m.cancelAtPeriodEnd, canPayNow: m.status === 'past_due',
    reauthRequired: !!m.mandateReauthRequired,
  };
}

// GET /api/billing/purchases — everything running, each with its own term, and the pooled totals
export async function listPurchases(workspaceId: Id) {
  const now = new Date();
  const [ent, main, extras, addOns, blocked, monthlyLive, monthlyEnded] = await Promise.all([
    getEntitlements(workspaceId, { fresh: true }),
    liveSubscription(workspaceId, ['trialing', 'active', 'past_due']),
    ExtraPurchase.find({ workspaceId, $or: [{ status: 'active' }, { endsAt: { $gt: new Date(now.getTime() - 90 * 86_400_000) } }] }).sort({ endsAt: 1 }).lean(),
    UsageAddOn.find({ workspaceId, status: 'active', expiresAt: { $gt: new Date(now.getTime() - 90 * 86_400_000) } }).sort({ expiresAt: 1 }).lean(),
    blockedReason(workspaceId),
    liveExtras(workspaceId),
    Subscription.find({ workspaceId, isExtra: true, status: { $in: ['expired', 'cancelled'] }, paidCount: { $gt: 0 }, endedAt: { $gt: new Date(now.getTime() - 90 * 86_400_000) } }).sort({ endedAt: -1 }).lean(),
  ]);
  const mainSeats = main?.seats ?? null;
  return {
    eligible: !blocked, reason: blocked, currency: main?.currency || null,
    main: main ? {
      id: String(main._id), kind: 'plan', status: main.status, billingType: main.billingType, termMonths: main.termMonths ?? (main.billingType === 'prepaid' ? undefined : 1),
      seats: mainSeats, modules: main.modules, tierCode: main.planCode,
      startsAt: main.currentPeriodStart, endsAt: main.status === 'trialing' ? main.trialEnd : main.currentPeriodEnd,
      totalMinor: main.totalMinor, cancelAtPeriodEnd: !!main.cancelAtPeriodEnd,
    } : null,
    extras: [...monthlyLive.map((m) => monthlyRow(m, now)), ...(monthlyEnded as any[]).map((m) => monthlyRow(m, now)), ...extras.map((e: any) => ({
      id: String(e._id), kind: 'seats_modules', status: e.status === 'active' && e.endsAt > now ? 'active' : 'expired',
      seats: e.seats, modules: e.modules, termMonths: e.termMonths, startsAt: e.startsAt, endsAt: e.endsAt,
      currency: e.currency, amountMinor: e.amountMinor, taxMinor: e.taxMinor, totalMinor: e.totalMinor, billingType: 'prepaid',
    }))],
    addOns: addOns.map((a: any) => ({
      id: String(a._id), kind: 'addon', status: a.expiresAt > now ? 'active' : 'expired', name: a.packName, usage: a.usage,
      startsAt: a.startsAt, endsAt: a.expiresAt, currency: a.currency, amountMinor: a.amountMinor, taxMinor: a.taxMinor, totalMinor: a.totalMinor,
    })),
    pool: {
      seats: ent.limits.seats, seatsFromExtras: ent.extraPurchases.seats, modules: ent.modules,
      storageBytes: ent.limits.storageBytes, aiCredits: ent.limits.aiCredits, whatsappCredits: ent.limits.whatsappCredits, emailCredits: ent.limits.emailCredits,
      addOnUsage: ent.addOnUsage,
    },
  };
}

const REMINDER_DAYS = [7, 1] as const;

/** Hourly: end extras whose term is over, and remind the owner 7 and 1 days before. Returns how many changed. */
export async function runExtraPurchaseExpiry(now = new Date()): Promise<number> {
  let n = 0;
  const ended = await ExtraPurchase.find({ status: 'active', endsAt: { $lte: now } });
  for (const e of ended) {
    e.status = 'expired';
    await e.save();
    invalidateEntitlements(e.workspaceId);
    await notifyOwner(e.workspaceId, 'plan-expired', 'Your extra seats and modules have ended', `The ${e.termMonths}-month purchase of ${e.seats} extra seat${e.seats === 1 ? '' : 's'} ended on ${day(e.endsAt)}. Buy again to keep them.`, '/pricing?mode=add-seats');
    n++;
  }
  const running = await ExtraPurchase.find({ status: 'active', endsAt: { $gt: now } });
  for (const e of running) {
    const days = Math.ceil((e.endsAt.getTime() - now.getTime()) / 86_400_000);
    const due = REMINDER_DAYS.filter((d) => d >= days && !e.remindersSent.includes(d)).pop();
    if (due === undefined) continue;
    e.remindersSent = [...new Set([...e.remindersSent, ...REMINDER_DAYS.filter((d) => d >= days)])];
    await e.save();
    await notifyOwner(e.workspaceId, 'renewal-reminder', 'Your extra seats and modules end soon', `${e.seats} extra seat${e.seats === 1 ? '' : 's'} ${days <= 1 ? 'end tomorrow' : `end in ${days} days`} (${day(e.endsAt)}). Buy again to keep them.`, '/pricing?mode=add-seats');
    n++;
  }
  return n;
}
