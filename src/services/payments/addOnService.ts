/**
 * Usage add-ons ("top-ups"): extra AI credits, emails, storage and WhatsApp bought on top of a
 * plan that is already running, paid once, valid for ADDON_VALID_MONTHS.
 *
 *   GET  /api/billing/addons         the packs on sale + what is running now
 *   POST /api/billing/addons/orders  price the pack on the server → PaymentIntent → gateway order
 *   POST /api/billing/verify-order   (existing) signature → finalizePayment() → paymentEffects.creditTopup
 *
 * A pack mirrors a paid usage tier (Starter / Growth / Business): it ADDS that tier's amounts to
 * the plan and costs that tier's monthly price from the catalogue (the SuperAdmin sets those prices,
 * so there is nothing new to maintain). The browser only names the pack; the amount is always
 * worked out here. Nothing is granted until the payment is captured: the UsageAddOn row is created
 * by the finaliser, not by this file.
 */
import mongoose from 'mongoose';
import PaymentIntent from '../../models/PaymentIntent';
import { productName } from '../../config/payments';
import { BillingCurrency } from '../../config/plans';
import { getEntitlements } from '../entitlementService';
import { ADDON_VALID_MONTHS, AddOnUsage } from '../addOnUsage';
import { eligibleGateways, gatewayChoices } from './gatewayRegistry';
import { catalogueFor } from './catalogService';
import { demoPaymentsEnabled } from '../../config/payments';
import { ADDON_RESOURCES, ADDON_DEFS, BILLING_TERMS, isAddOnResource, AddOnResource } from '../../config/addOns';
import { getAddOnPricing, requireSellable, addOnPrice, quantityProblem, usageFor, addOnName } from './addOnPricing';
import { taxFor } from './pricing';
import { startOrder } from './paymentService';
import { liveSubscription, assertGatewayAllowed } from './subscriptionCommon';
import { BillingError, loadOwner, billingCurrencyFor, gstFor, missingBuyerFields, audit } from './billingSupport';

type Id = string | mongoose.Types.ObjectId;

/** Plan states that may buy a pack: paying or on the free trial. Not past due, not already cancelling. */
const BUYING_STATES = ['trialing', 'active'] as const;

export interface AddOnPack {
  code: string;
  name: string;
  description?: string;
  usage: AddOnUsage;
  currency: BillingCurrency;
  priceMinor: number;      // before GST
  taxMinor: number;
  totalMinor: number;
  validMonths: number;
}

const usageOf = (u: any): AddOnUsage => ({
  aiCredits: Math.max(0, Number(u?.aiCredits) || 0),
  emailCredits: Math.max(0, Number(u?.emailCredits) || 0),
  storageBytes: Math.max(0, Number(u?.storageBytes) || 0),
  whatsappCredits: Math.max(0, Number(u?.whatsappCredits) || 0),
});

/** Why this workspace can't buy a pack right now, or null when it can. */
export async function blockedReason(workspaceId: Id): Promise<{ code: string; message: string } | null> {
  const sub = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  if (!sub) return { code: 'NO_ACTIVE_PLAN', message: 'Add-ons are available once you have a plan. Build your plan first.' };
  if (sub.status === 'trialing' && sub.cardlessTrial) return { code: 'TRIAL_RUNNING', message: 'Add-ons are available once you buy a plan. Your free trial includes the Base usage allowance.' };
  if (sub.status === 'past_due') return { code: 'PAYMENT_DUE', message: 'Pay the amount due on your plan before buying an add-on.' };
  if (sub.cancelAtPeriodEnd) return { code: 'PLAN_ENDING', message: 'Your plan is set to end, so add-ons are paused. Keep your plan to buy one.' };
  if (!(BUYING_STATES as readonly string[]).includes(sub.status)) return { code: 'NO_ACTIVE_PLAN', message: 'Add-ons need an active plan.' };
  return null;
}

/** The packs on sale in `currency`, priced for this buyer (GST only where it applies). */
async function packsFor(workspaceId: Id, currency: BillingCurrency, gst: boolean): Promise<AddOnPack[]> {
  const cat = await catalogueFor(currency);
  const packs: AddOnPack[] = [];
  for (const t of cat.tiers) {
    if (t.isBase || t.monthlyMinor === null || t.monthlyMinor === undefined || t.monthlyMinor <= 0) continue;
    const amounts = taxFor(t.monthlyMinor, gst);
    packs.push({
      code: t.code, name: t.name, description: t.description || undefined, usage: usageOf(t.usage), currency,
      priceMinor: amounts.taxableMinor, taxMinor: amounts.taxMinor, totalMinor: amounts.totalMinor, validMonths: ADDON_VALID_MONTHS,
    });
  }
  return packs;
}

// GET /api/billing/addons
export async function listAddOns(workspaceId: Id) {
  const owner = await loadOwner(workspaceId);
  const blocked = await blockedReason(workspaceId);
  const sub = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  // A running plan has a locked currency; before one exists the suggestion is shown, but nothing can be bought.
  const currency = (sub?.currency as BillingCurrency) || billingCurrencyFor(owner);
  const gst = gstFor(owner, currency);
  const [packs, resources, gateways, choices, ent] = await Promise.all([
    packsFor(workspaceId, currency, gst), resourcesFor(currency), eligibleGateways(currency), gatewayChoices(currency), getEntitlements(workspaceId, { fresh: true }),
  ]);
  return {
    currency,
    gst,
    gstNote: gst ? 'Prices exclude 18% tax, which is added at checkout.' : 'No tax applies to customers outside India (export of services).',
    eligible: !blocked,
    reason: blocked,
    validMonths: ADDON_VALID_MONTHS,
    // Pick-your-amount add-ons: emails, AI credits, storage, WhatsApp (slider + typed number). `packs` is the older fixed-pack list.
    resources,
    packs,
    gateways,
    gatewayChoices: choices,
    demoPayments: demoPaymentsEnabled(),
    active: ent.addOns,
    limits: ent.limits,
  };
}

/** What one buyable resource looks like to the browser: the slider's range and quick picks, never a price table. */
export interface AddOnResourceView {
  resource: AddOnResource;
  label: string;
  description: string;
  unitNoun: string;
  unitSingular: string;
  min: number;
  max: number;
  step: number;
  presets: number[];
  carriesOver: boolean;
  /** Terms (months) it can be bought for, as the SuperAdmin set them. Ignored when carriesOver (one-time top-up). */
  terms: number[];
  /** Price of the minimum amount, before GST — for the "from ₹X" on the card. */
  fromPriceMinor: number;
  /** Price of one unit before any discount (major units), e.g. 0.5 for ₹0.50 an email. */
  unitPrice: number;
  /** Quantity ranges and their discount %, so the window can show what's on offer. */
  discounts: Array<{ fromQty: number; toQty: number | null; percent: number }>;
  gstApplicable: boolean;
}

/** Resources switched on and priced in `currency`. */
export async function resourcesFor(currency: BillingCurrency): Promise<AddOnResourceView[]> {
  const all = await getAddOnPricing();
  const out: AddOnResourceView[] = [];
  for (const key of ADDON_RESOURCES) {
    const r = all.get(key);
    const unitPrice = r?.unitPrices[currency];
    if (!r || !r.isActive || !unitPrice) continue;
    const def = ADDON_DEFS[key];
    const from = addOnPrice(unitPrice, r.discounts, r.minQty);
    out.push({
      resource: key, label: def.label, description: def.description, unitNoun: def.unitNoun, unitSingular: def.unitSingular,
      unitPrice, discounts: r.discounts.map((d) => ({ fromQty: d.fromQty, toQty: d.toQty ?? null, percent: d.percent })), gstApplicable: r.gstApplicable,
      min: r.minQty, max: r.maxQty, step: r.stepQty, presets: def.presets.filter((p) => p >= r.minQty && p <= r.maxQty && (p - r.minQty) % r.stepQty === 0),
      carriesOver: r.carriesOver, terms: [...r.allowedTerms], fromPriceMinor: from.priceMinor,
    });
  }
  return out;
}


export interface QuoteAddOnInput { resource: unknown; quantity: unknown; currency?: unknown; months?: unknown }

/** Price `quantity` of a resource for this workspace (currency, GST). Throws a precise BillingError. */
async function priceAddOn(workspaceId: Id, input: QuoteAddOnInput) {
  const owner = await loadOwner(workspaceId);
  const sub = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  const currency = (sub?.currency as BillingCurrency) || billingCurrencyFor(owner, input.currency);
  if (sub && input.currency && String(input.currency).toUpperCase() !== currency) {
    throw new BillingError(409, 'CURRENCY_LOCKED', `This workspace is billed in ${currency}.`, { billingCurrency: currency });
  }
  const resource = String(input.resource || '');
  if (!isAddOnResource(resource)) throw new BillingError(422, 'ADDON_NOT_AVAILABLE', 'That add-on isn’t on sale right now');
  const sellable = await requireSellable(resource, currency);
  const problem = quantityProblem(sellable, input.quantity);
  if (problem) throw new BillingError(422, 'ADDON_QUANTITY_INVALID', problem, { min: sellable.minQty, max: sellable.maxQty, step: sellable.stepQty });
  const quantity = Number(input.quantity);
  // A term (N months) buys N months of the monthly amount at once: N × the credits, valid for N months. Volume discounts
  // apply to the whole amount. Emails carry over until used, so they have no term.
  const rawMonths = Number(input.months ?? 1);
  if (!(sellable.allowedTerms as readonly number[]).includes(rawMonths) && !sellable.carriesOver) throw new BillingError(422, 'INVALID_TERM', 'That duration isn’t on offer for this add-on', { terms: sellable.allowedTerms });
  const months = sellable.carriesOver ? 1 : rawMonths;
  const totalQty = quantity * months;
  const price = addOnPrice(sellable.unitPrice, sellable.discounts, totalQty);
  // GST only where the add-on is set to carry it AND this buyer owes it (India).
  const buyerOwesGst = gstFor(owner, currency);
  const gst = sellable.gstApplicable && buyerOwesGst;
  // Why there is no GST on the bill, so the checkout and the invoice can say so plainly.
  const gstExcludedReason: 'not_charged' | 'outside_india' | null = gst ? null : !sellable.gstApplicable ? 'not_charged' : 'outside_india';
  const amounts = taxFor(price.priceMinor, gst);
  if (amounts.totalMinor < 100) throw new BillingError(422, 'AMOUNT_TOO_SMALL', 'The total is below the minimum charge');
  return {
    resource, quantity, months, currency, gst, gstExcludedReason, def: sellable.def, carriesOver: sellable.carriesOver,
    unitPrice: price.unitPrice, effectiveUnitPrice: price.effectiveUnitPrice, grossMinor: price.grossMinor,
    discountPercent: price.discountPercent, discountMinor: price.discountMinor, slabs: price.slabs, priceMinor: amounts.taxableMinor, taxMinor: amounts.taxMinor, totalMinor: amounts.totalMinor,
    name: months > 1 ? `${addOnName(sellable.def, quantity)} a month for ${months} months` : addOnName(sellable.def, quantity), usage: usageFor(sellable.def, totalQty),
  };
}

// POST /api/billing/addons/quote
export async function quoteAddOn(workspaceId: Id, input: QuoteAddOnInput) {
  const p = await priceAddOn(workspaceId, input);
  return {
    resource: p.resource, quantity: p.quantity, name: p.name, currency: p.currency, gst: p.gst, gstExcludedReason: p.gstExcludedReason,
    unitPrice: p.unitPrice, effectiveUnitPrice: p.effectiveUnitPrice, unitSingular: p.def.unitSingular,
    grossMinor: p.grossMinor, discountPercent: p.discountPercent, discountMinor: p.discountMinor,
    slabs: p.slabs, // how each discount range applied to the units inside it (F09)
    priceMinor: p.priceMinor, taxMinor: p.taxMinor, totalMinor: p.totalMinor,
    months: p.months, totalQuantity: p.quantity * p.months,
    validMonths: p.carriesOver ? null : p.months, carriesOver: p.carriesOver,
  };
}

export interface StartAddOnInput { packCode?: unknown; resource?: unknown; quantity?: unknown; months?: unknown; gateway?: unknown; currency?: unknown }

// POST /api/billing/addons/orders
export async function startAddOnOrder(workspaceId: Id, actor: string, input: StartAddOnInput) {
  const blocked = await blockedReason(workspaceId);
  if (blocked) throw new BillingError(409, blocked.code, blocked.message);

  const owner = await loadOwner(workspaceId);
  const missing = missingBuyerFields(owner);
  if (missing.length) throw new BillingError(422, 'BILLING_DETAILS_INCOMPLETE', 'Add your billing details before buying', { missing });

  const sub = await liveSubscription(workspaceId, ['trialing', 'active']);
  const currency = (sub?.currency as BillingCurrency) || billingCurrencyFor(owner, input.currency);
  // A running plan fixes the currency; asking for the other one is an error, not a silent switch.
  if (input.currency && String(input.currency).toUpperCase() !== currency) {
    throw new BillingError(409, 'CURRENCY_LOCKED', `This workspace is billed in ${currency}.`, { billingCurrency: currency });
  }
  const gst = gstFor(owner, currency);

  // New: a resource and an amount. Old: a fixed pack that mirrors a usage tier.
  const custom = input.resource ? await priceAddOn(workspaceId, { resource: input.resource, quantity: input.quantity, months: input.months, currency: input.currency }) : null;
  const code = String(input.packCode || '').toLowerCase();
  const pack = custom ? null : (await packsFor(workspaceId, currency, gst)).find((p) => p.code === code);
  if (!custom && !pack) throw new BillingError(404, 'PACK_NOT_FOUND', 'That add-on is not on sale right now');

  const options = await eligibleGateways(currency);
  const requested = input.gateway ? String(input.gateway) : (options.find((o) => o.isDefault) || options[0])?.code;
  if (!requested) throw new BillingError(503, 'NO_GATEWAY', 'Payments are temporarily unavailable. Please try again shortly');
  const gateway = await assertGatewayAllowed(currency, requested);

  // One open add-on order at a time: starting another replaces it.
  await PaymentIntent.updateMany(
    { workspaceId, purpose: 'credit_topup', status: { $in: ['created', 'pending'] } },
    { $set: { status: 'cancelled' } },
  );

  const priced = custom
    ? {
        code: `addon_${custom.resource}`, name: custom.name, usage: custom.usage, validMonths: custom.carriesOver ? ADDON_VALID_MONTHS : custom.months,
        priceMinor: custom.priceMinor, taxMinor: custom.taxMinor, totalMinor: custom.totalMinor,
      }
    : pack!;
  const { intent, checkout } = await startOrder({
    workspaceId,
    purpose: 'credit_topup',
    gateway,
    currency,
    amountMinor: priced.priceMinor,
    taxMinor: priced.taxMinor,
    description: `${productName()} ${priced.name} usage add-on`,
    metadata: {
      packCode: priced.code, packName: priced.name, usage: priced.usage, validMonths: priced.validMonths,
      // Emails bought for a term lapse with it; carry-over emails stay until used.
      emailsExpire: !!custom && !custom.carriesOver,
      ...(custom ? { resource: custom.resource, quantity: custom.quantity, months: custom.months, unitPrice: custom.unitPrice, discountPercent: custom.discountPercent } : {}),
    },
  });
  await audit({
    workspaceId, actor, action: 'addon.order_started', targetType: 'PaymentIntent', targetId: String(intent._id),
    after: { packCode: priced.code, ...(custom ? { resource: custom.resource, quantity: custom.quantity } : {}), gateway, currency, totalMinor: priced.totalMinor },
  });
  return {
    intentId: String(intent._id),
    pack: priced,
    quote: { currency, gst: custom ? custom.gst : gst, gstExcludedReason: custom ? custom.gstExcludedReason : null, taxableMinor: priced.priceMinor, taxMinor: priced.taxMinor, totalMinor: priced.totalMinor },
    checkoutSession: checkout,
  };
}
