/**
 * Renew the plan and buy extra seats / modules in ONE payment.
 *
 *   POST /api/billing/renewal-bundle/quote    price both halves (nothing created)
 *   POST /api/billing/renewal-bundle/orders   price on the server → one PaymentIntent → gateway order
 *   verify-order / webhook                    (existing) → finalizePayment → paymentEffects.renewalBundle
 *
 * The two halves keep their own rules: the plan term starts when the running one ends (or now, when it has ended),
 * the extra starts when paid and runs for its own term. The browser names seats, modules and terms; every amount is
 * worked out here, and the order is the sum of the halves, each taxed on its own like its stand-alone purchase.
 */
import mongoose from 'mongoose';
import PaymentIntent from '../../models/PaymentIntent';
import { productName } from '../../config/payments';
import { BillingCurrency, isPrepaidTerm } from '../../config/plans';
import { eligibleGateways } from './gatewayRegistry';
import { quotePurchase } from './catalogService';
import { liveSubscription, scheduledSubscription, assertGatewayAllowed, snapshotFromQuote, assertSeatsCoverTeam } from './subscriptionCommon';
import { addInterval, prepaidTermStart } from './proration';
import { startOrder } from './paymentService';
import { blockedReason } from './addOnService';
import { separatePurchaseBlock } from './extraPurchaseService';
import { renewalDefaults } from './prepaidService';
import { describeSnapshot } from './paymentEffects';
import { BillingError, loadOwner, billingCurrencyFor, gstFor, missingBuyerFields, audit } from './billingSupport';

type Id = string | mongoose.Types.ObjectId;

export interface BundleInput {
  /** Plan renewal. Seats, modules and tier left out = keep the plan (or the change scheduled for renewal). */
  plan?: { termMonths?: unknown; seats?: unknown; modules?: unknown; tierCode?: unknown };
  /** Optional extra purchase paid in the same go. */
  extra?: { seats?: unknown; modules?: unknown; termMonths?: unknown } | null;
  currency?: unknown;
  gateway?: unknown;
}

/** The sum of two halves, each already taxed on its own (pure). */
export function sumParts(parts: Array<{ taxableMinor: number; taxMinor: number; totalMinor: number }>) {
  return parts.reduce((a, p) => ({ taxableMinor: a.taxableMinor + p.taxableMinor, taxMinor: a.taxMinor + p.taxMinor, totalMinor: a.totalMinor + p.totalMinor }), { taxableMinor: 0, taxMinor: 0, totalMinor: 0 });
}

const hasExtra = (e: BundleInput['extra']) => !!e && (Number(e.seats) > 0 || (Array.isArray(e.modules) && e.modules.length > 0));

async function price(workspaceId: Id, input: BundleInput) {
  const live = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  const { input: planIn } = renewalDefaults(live, { tierCode: input.plan?.tierCode as string | undefined, modules: input.plan?.modules, seats: input.plan?.seats });
  const owner = await loadOwner(workspaceId);
  const currency = (live?.currency as BillingCurrency) || billingCurrencyFor(owner, input.currency);
  if (live && input.currency && String(input.currency).toUpperCase() !== currency) {
    throw new BillingError(409, 'CURRENCY_LOCKED', `This workspace is billed in ${currency}.`, { billingCurrency: currency });
  }
  const gst = gstFor(owner, currency);
  const planTerm = Number(input.plan?.termMonths ?? 12);
  if (!isPrepaidTerm(planTerm)) throw new BillingError(422, 'INVALID_TERM', 'Choose one of the prepaid durations on offer for the plan');

  const main = await quotePurchase(workspaceId, {
    tierCode: planIn.tierCode, modules: planIn.modules, seats: planIn.seats, billingType: 'prepaid', termMonths: planTerm, currency, gst,
  });
  const start = prepaidTermStart(live, new Date()).start;
  const mainPart = { ...main, startsAt: start, endsAt: addInterval(start, 'month', planTerm, start.getUTCDate()) };

  let extraPart: (Awaited<ReturnType<typeof quotePurchase>> & { startsAt: Date; endsAt: Date }) | null = null;
  if (hasExtra(input.extra)) {
    const e = input.extra!;
    const term = Number(e.termMonths ?? 12);
    if (!isPrepaidTerm(term)) throw new BillingError(422, 'INVALID_TERM', 'Choose one of the prepaid durations on offer for the extra seats and modules');
    const q = await quotePurchase(workspaceId, { tierCode: 'base', modules: Array.isArray(e.modules) ? (e.modules as string[]) : [], seats: e.seats, billingType: 'prepaid', termMonths: term, currency, gst, extra: true });
    const now = new Date();
    extraPart = { ...q, startsAt: now, endsAt: addInterval(now, 'month', term, now.getUTCDate()) };
  }
  const totals = sumParts([mainPart.quote, ...(extraPart ? [extraPart.quote] : [])]);
  return { live, owner, currency, gst, main: mainPart, extra: extraPart, totals };
}

const view = (p: { quote: any; lines: any; seats: number; modules: any; startsAt: Date; endsAt: Date }) => ({
  quote: p.quote, lines: p.lines, seats: p.seats, modules: p.modules, startsAt: p.startsAt, endsAt: p.endsAt,
});

export async function quoteRenewalBundle(workspaceId: Id, input: BundleInput) {
  const blocked = hasExtra(input.extra) ? (await blockedReason(workspaceId)) ?? (await separatePurchaseBlock(workspaceId)) : null;
  const r = await price(workspaceId, input);
  return {
    eligible: !blocked, reason: blocked,
    currency: r.currency, gst: r.gst,
    plan: view(r.main), extra: r.extra ? view(r.extra) : null,
    totals: r.totals,
    // Both halves end on their own dates, shown so nobody assumes one renews the other.
    note: r.extra ? 'The plan term starts when your current one ends. The extra seats and modules start today and end on their own date.' : null,
  };
}

export async function startRenewalBundle(workspaceId: Id, actor: string, input: BundleInput) {
  if (hasExtra(input.extra)) {
    const blocked = (await blockedReason(workspaceId)) ?? (await separatePurchaseBlock(workspaceId));
    if (blocked) throw new BillingError(409, blocked.code, blocked.message);
  }
  const r = await price(workspaceId, input);
  const missing = missingBuyerFields(r.owner);
  if (missing.length) throw new BillingError(422, 'BILLING_DETAILS_INCOMPLETE', 'Add your billing details before buying', { missing });
  if (await scheduledSubscription(workspaceId)) throw new BillingError(409, 'ALREADY_SCHEDULED', 'A plan is already booked to start when your current one ends');
  await assertSeatsCoverTeam(workspaceId, r.main.seats);

  const options = await eligibleGateways(r.currency);
  const requested = input.gateway ? String(input.gateway) : (options.find((o) => o.isDefault) || options[0])?.code;
  if (!requested) throw new BillingError(503, 'NO_GATEWAY', 'Payments are temporarily unavailable. Please try again shortly');
  const gateway = await assertGatewayAllowed(r.currency, requested);

  const mainSnap = snapshotFromQuote(r.main.quote, {});
  const extraSnap = r.extra ? snapshotFromQuote(r.extra.quote, {}) : null;
  const part = (q: { taxableMinor: number; taxMinor: number; totalMinor: number }, metadata: Record<string, unknown>) => ({ amountMinor: q.taxableMinor, taxMinor: q.taxMinor, totalMinor: q.totalMinor, metadata });

  // One open bundle at a time: starting another replaces it.
  await PaymentIntent.updateMany({ workspaceId, purpose: 'renewal_bundle', status: { $in: ['created', 'pending'] } }, { $set: { status: 'cancelled' } });
  const { intent, checkout } = await startOrder({
    workspaceId, purpose: 'renewal_bundle', gateway, currency: r.currency,
    amountMinor: r.totals.taxableMinor, taxMinor: r.totals.taxMinor,
    description: `${productName()} ${describeSnapshot(mainSnap)} renewal, ${r.main.quote.termMonths} months${extraSnap ? ` + additional ${describeSnapshot(extraSnap)}` : ''}`,
    metadata: {
      parts: {
        main: part(r.main.quote, { snapshot: mainSnap, termMonths: r.main.quote.termMonths, tierCode: r.main.tierCode, modules: r.main.modules, seats: r.main.seats }),
        ...(extraSnap && r.extra ? { extra: part(r.extra.quote, { snapshot: extraSnap, termMonths: r.extra.quote.termMonths, seats: r.extra.seats, modules: r.extra.modules }) } : {}),
      },
    },
  });
  await audit({
    workspaceId, actor, action: 'renewal_bundle.order_started', targetType: 'PaymentIntent', targetId: String(intent._id),
    after: { planTerm: r.main.quote.termMonths, extra: r.extra ? { seats: r.extra.seats, modules: r.extra.modules, termMonths: r.extra.quote.termMonths } : null, gateway, totalMinor: r.totals.totalMinor },
  });
  return { intentId: String(intent._id), currency: r.currency, plan: view(r.main), extra: r.extra ? view(r.extra) : null, totals: r.totals, checkoutSession: checkout };
}
