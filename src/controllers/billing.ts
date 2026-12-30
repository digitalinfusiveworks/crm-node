import { hiddenInApp } from '../config/globalModules';
import { MODULE_SEEDS } from '../config/modules';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import User from '../models/User';
import Subscription from '../models/Subscription';
import TeamMember from '../models/TeamMember';
import BillingPayment, { BILLING_PAYMENT_STATUSES } from '../models/BillingPayment';
import BillingInvoice from '../models/BillingInvoice';
import RefundRequest from '../models/RefundRequest';
import { isBillingType, isPrepaidTerm } from '../config/plans';
import { CHECKOUT_GATEWAYS, PAYMENT_METHODS, GATEWAY_CURRENCIES, demoPaymentsEnabled } from '../config/payments';
import { getEntitlements, seatsUsed } from '../services/entitlementService';
import {
  getCatalog, quote, getCurrent, startSubscription, verifySubscription, getCheckoutStatus, previewChange, changePlan,
  cancelScheduledChange, cancelSubscription, reactivateSubscription, setupAutoPay, payNow,
} from '../services/payments/subscriptionService';
import { startPrepaidOrder, verifyOrder } from '../services/payments/prepaidService';
import { listAddOns, startAddOnOrder, quoteAddOn } from '../services/payments/addOnService';
import { dashboard as billingDashboard } from '../services/payments/dashboardService';
import { quoteRenewalBundle, startRenewalBundle } from '../services/payments/renewalBundleService';
import { quoteExtra, startExtraOrder, startExtraMonthly, listPurchases } from '../services/payments/extraPurchaseService';
import { completeDemoPayment } from '../services/payments/demoPayments';
import { getReferralState, attachReferralAtPurchase } from '../services/purchaseReferralService';
import { getConfiguration, claimConfiguration, startTrialFrom, startFreeTrialFrom, checkoutFrom } from '../services/payments/pricingConfigurations';
import { streamBillingInvoicePdf, invoiceDownloadUrl, invoiceFileBytes, invoiceFileName, issueInvoiceForPayment } from '../services/payments/invoiceService';
import { enqueueOutbox, kickOutbox } from '../services/payments/outbox';
import { BillingError, buyerDetails, billingCurrencyFor, missingBuyerFields, audit } from '../services/payments/billingSupport';
import { ownerOrAdminActor } from '../services/payments/subscriptionCommon';
import { eligibleGateways, gatewayChoices } from '../services/payments/gatewayRegistry';
import { isValidGstin, gstinStateCode, isIndia } from '../services/payments/tax';
import { GatewayError } from '../services/payments/types';
import { sendBillingAlert } from '../services/payments/billingAlerts';
import { resolveBuyerGeo } from '../utils/buyerGeo';

/**
 * SaaS billing for the workspace (BILLING_V2_PLAN.md §11). The workspace OWNER
 * and members with the Admin access level have identical billing rights
 * (routes use requireOwnerOrAdminAccess); every action is audit-logged with
 * who did it ('owner:<id>' / 'admin:<memberId>'). Only the SuperAdmin refunds.
 *
 * The browser only ever sends a tier code, module keys, billing type, term
 * and an optional coupon code — never a price.
 */
const ws = (req: Request) => (req as any).workspaceId as string;
const actor = (req: Request) => ownerOrAdminActor({ accountType: (req as any).accountType, userId: (req as any).userId });

/** One error shape for every billing endpoint. */
export function sendBillingError(res: Response, err: unknown, where: string): void {
  if (err instanceof BillingError) {
    res.status(err.status).json({ code: err.code, message: err.message, ...(err.details || {}) });
    return;
  }
  if (err instanceof GatewayError) {
    console.error(`[billing/${where}] ${err.gateway} error`, err.status, err.message);
    const clientSide = err.status === 422 || err.code === 'PHONE_REQUIRED';
    res.status(clientSide ? 422 : 502).json({ code: err.code || 'GATEWAY_ERROR', gateway: err.gateway, message: clientSide ? err.message : 'The payment provider returned an error. Please try again.' });
    return;
  }
  console.error(`[billing/${where}]`, err);
  res.status(500).json({ message: 'Server error' });
}

function str(v: unknown): string | undefined {
  return v === undefined || v === null || v === '' ? undefined : String(v);
}

async function isBillingAdmin(req: Request): Promise<boolean> {
  if ((req as any).accountType === 'owner') return true;
  if ((req as any).accountType !== 'member') return false;
  const m = await TeamMember.findById((req as any).userId).select('role').populate('role', 'accessLevel');
  return (m?.role as any)?.accessLevel === 'Admin';
}

// ─── catalogue & quote ─────────────────────────────────────────────────────

// GET /api/billing/plans
export async function listPlans(req: Request, res: Response): Promise<void> {
  try { res.json(await getCatalog(ws(req), req.query.currency)); }
  catch (err) { sendBillingError(res, err, 'plans'); }
}

// POST /api/billing/quote
export async function postQuote(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    const billingType = b.billingType || 'recurring';
    if (!Array.isArray(b.modules) || !isBillingType(billingType)) { res.status(400).json({ code: 'INVALID_INPUT', message: 'seats, modules[] and billingType (recurring|prepaid) are required (tierCode optional — Base by default)' }); return; }
    res.json(await quote(ws(req), { tierCode: str(b.tierCode), modules: b.modules, seats: b.seats, billingType, termMonths: Number(b.termMonths) || undefined, couponCode: str(b.couponCode), currency: str(b.currency) }));
  } catch (err) { sendBillingError(res, err, 'quote'); }
}

// GET /api/billing/payment-methods
export async function paymentMethods(req: Request, res: Response): Promise<void> {
  try {
    const owner = await User.findById(ws(req));
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }
    const currency = owner.billingCurrency || billingCurrencyFor(owner, str(req.query.currency));
    const [gateways, choices] = await Promise.all([eligibleGateways(currency), gatewayChoices(currency)]);
    res.json({
      currency,
      demo: demoPaymentsEnabled(),
      gateways: gateways.map((g) => ({ ...g, ...(PAYMENT_METHODS as any)[g.code], cardForm: 'gateway' })),
      gatewayChoices: choices.map((g) => ({ ...g, methods: (PAYMENT_METHODS as any)[g.code] || null })),
      note: 'Cards are always entered in the payment provider’s own secure card form.',
      supported: CHECKOUT_GATEWAYS.filter((c) => GATEWAY_CURRENCIES[c].includes(currency)),
    });
  } catch (err) { sendBillingError(res, err, 'payment-methods'); }
}

// ─── state ─────────────────────────────────────────────────────────────────

// GET /api/billing/entitlement — any workspace user
export async function getEntitlement(req: Request, res: Response): Promise<void> {
  try {
    const ent = await getEntitlements(ws(req), { fresh: true });
    res.json({
      tier: ent.tier, planName: ent.planName, state: ent.state, paid: ent.paid, modules: ent.modules, disabledModules: ent.disabledModules || [], lapsed: !!ent.lapsed, singleSession: !!ent.singleSession, features: ent.features,
      limits: ent.limits, billingType: ent.billingType || null, paidThrough: ent.paidThrough || null, nextChargeAt: ent.nextChargeAt || null,
      trialEnd: ent.trialEnd || null, graceEndsAt: ent.graceEndsAt || null, cancelAtPeriodEnd: ent.cancelAtPeriodEnd, enforced: ent.enforced,
    });
  } catch (err) { sendBillingError(res, err, 'entitlement'); }
}

// GET /api/billing/me — entitlement for everyone; owner / Admin also get the plan, details and recent payments
export async function getMyBilling(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = ws(req);
    const ent = await getEntitlements(workspaceId, { fresh: true });
    const off: string[] = ent.disabledModules || [];
    const hidden = hiddenInApp(off, MODULE_SEEDS.map((m) => m.key));
    const out: Record<string, unknown> = {
      disabledPaths: hidden.paths, disabledPermissions: hidden.permissions,
      plan: ent.tier, planName: ent.planName, state: ent.state, enforced: ent.enforced, modules: ent.modules, disabledModules: ent.disabledModules || [], lapsed: !!ent.lapsed, singleSession: !!ent.singleSession, limits: ent.limits, features: ent.features,
      trialEnd: ent.trialEnd || null, currentPeriodEnd: ent.currentPeriodEnd || null, graceEndsAt: ent.graceEndsAt || null,
      cancelAtPeriodEnd: ent.cancelAtPeriodEnd, usage: { seats: await seatsUsed(workspaceId) },
    };
    if (ent.state === 'trialing') {
      // Everyone in the workspace sees the trial banner, so this is outside the admin-only block.
      const trialSub = await Subscription.findOne({ workspaceId, isExtra: { $ne: true }, status: 'trialing' }).select('trialStart trialEnd cardlessTrial').lean();
      if (trialSub?.trialEnd) {
        const msLeft = trialSub.trialEnd.getTime() - Date.now();
        out.trial = {
          startsAt: trialSub.trialStart || null, endsAt: trialSub.trialEnd, cardless: !!trialSub.cardlessTrial,
          daysTotal: trialSub.trialStart ? Math.max(1, Math.round((trialSub.trialEnd.getTime() - trialSub.trialStart.getTime()) / 86_400_000)) : null,
          daysLeft: Math.max(0, Math.ceil(msLeft / 86_400_000)),
        };
      }
    }
    if (await isBillingAdmin(req)) {
      const owner = await User.findById(workspaceId);
      Object.assign(out, await getCurrent(workspaceId));
      out.billingCurrency = owner ? billingCurrencyFor(owner) : null;
      out.currencyLocked = !!owner?.billingCurrency;
      out.billingDetailsMissing = owner ? missingBuyerFields(owner) : [];
    }
    res.json(out);
  } catch (err) { sendBillingError(res, err, 'me'); }
}

// GET /api/billing/current
export async function current(req: Request, res: Response): Promise<void> {
  try { res.json(await getCurrent(ws(req))); }
  catch (err) { sendBillingError(res, err, 'current'); }
}

// GET /api/billing/payments — every attempt with its status
export async function listPayments(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const filter: Record<string, unknown> = { workspaceId: ws(req) };
    if (req.query.status) {
      const st = String(req.query.status).split(',').filter((s) => (BILLING_PAYMENT_STATUSES as readonly string[]).includes(s));
      if (st.length) filter.status = { $in: st };
    }
    const [items, total] = await Promise.all([
      BillingPayment.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
        .select('gateway gatewayPaymentId purpose status method failureCode failureReason attempt amountMinor currency taxableMinor cgstMinor sgstMinor igstMinor supplyType paidAt failedAt periodStart periodEnd planCode refundedMinor needsReview billingInvoiceId discountMinor couponCode gatewayOrderId createdAt')
        .lean(),
      BillingPayment.countDocuments(filter),
    ]);
    res.json({ items: items.map((p) => ({ ...p, status: p.needsReview ? 'under_review' : p.status })), total, page, limit });
  } catch (err) { sendBillingError(res, err, 'payments'); }
}

// GET /api/billing/status/:id
export async function checkoutStatus(req: Request, res: Response): Promise<void> {
  try { res.json(await getCheckoutStatus(ws(req), String(req.params.id))); }
  catch (err) { sendBillingError(res, err, 'status'); }
}

// ─── billing details ───────────────────────────────────────────────────────

// GET /api/billing/details
export async function getBillingDetails(req: Request, res: Response): Promise<void> {
  try {
    const owner = await User.findById(ws(req));
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }
    res.json({ details: buyerDetails(owner), saved: owner.billingDetails || {}, billingCurrency: billingCurrencyFor(owner), currencyLocked: !!owner.billingCurrency, missing: missingBuyerFields(owner) });
  } catch (err) { sendBillingError(res, err, 'details'); }
}

// PUT /api/billing/details
export async function updateBillingDetails(req: Request, res: Response): Promise<void> {
  try {
    const owner = await User.findById(ws(req));
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }
    const before = { ...(owner.billingDetails as any || {}) };
    const allowed = ['legalName', 'gstin', 'address', 'city', 'state', 'stateCode', 'country', 'postalCode', 'email', 'phone'] as const;
    const next: Record<string, string | undefined> = { ...(owner.billingDetails as any || {}) };
    for (const k of allowed) {
      if (req.body?.[k] === undefined) continue;
      const v = req.body[k] === null ? '' : String(req.body[k]).trim();
      next[k] = v || undefined;
    }
    if (next.gstin) {
      next.gstin = next.gstin.toUpperCase();
      if (!isValidGstin(next.gstin)) { res.status(400).json({ code: 'INVALID_GSTIN', message: 'GSTIN format is invalid' }); return; }
    }
    // Country → ISO code (unknown / misspelt countries are refused); for India the state code comes from the GSTIN, else the state
    // name, and is recalculated on every save so an old code is never kept after the state changes (F07 / F08).
    const geo = resolveBuyerGeo(next, next.gstin ? gstinStateCode(next.gstin) : null, {
      country: req.body?.country !== undefined, state: req.body?.state !== undefined || req.body?.stateCode !== undefined, stateCode: req.body?.stateCode !== undefined,
    });
    if (!geo.ok) { res.status(400).json({ code: geo.code, message: geo.message }); return; }
    next.country = geo.country;
    next.state = geo.state;
    next.stateCode = geo.stateCode;
    if (next.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) { res.status(400).json({ code: 'INVALID_EMAIL', message: 'Billing email is invalid' }); return; }
    // After the first purchase the GST treatment is fixed: moving the billing country between India and
    // abroad would change whether GST applies to a plan that is already priced.
    const prevCountry = buyerDetails(owner).country;
    if (owner.billingCurrency && next.country && prevCountry && isIndia(next.country) !== isIndia(prevCountry)) {
      res.status(409).json({ code: 'COUNTRY_LOCKED', message: 'Your billing country can’t be moved between India and another country after purchase (it changes GST). Contact support.' });
      return;
    }
    owner.billingDetails = next as any;
    await owner.save();
    await audit({ workspaceId: owner._id as any, actor: actor(req), action: 'billing_details.updated', before, after: next });
    res.json({ details: buyerDetails(owner), billingCurrency: billingCurrencyFor(owner), currencyLocked: !!owner.billingCurrency, missing: missingBuyerFields(owner) });
  } catch (err) { sendBillingError(res, err, 'details'); }
}

// ─── monthly ───────────────────────────────────────────────────────────────

// POST /api/billing/subscriptions — monthly: mandate set-up (+ 30-day trial when eligible)
export async function createSubscription(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    if (!Array.isArray(b.modules) || !b.gateway) {
      res.status(400).json({ code: 'INVALID_INPUT', message: 'seats, modules[] and gateway are required (tierCode optional — Base by default)' });
      return;
    }
    // Optional affiliate code typed on the pricing / checkout page: confirmed before any payment starts.
    await attachReferralAtPurchase(ws(req), b.referralCode, actor(req));
    res.status(201).json(await startSubscription(ws(req), actor(req), {
      tierCode: str(b.tierCode), modules: b.modules, seats: b.seats, gateway: String(b.gateway), couponCode: str(b.couponCode), mandateMethod: str(b.mandateMethod), currency: str(b.currency),
    }));
  } catch (err) { sendBillingError(res, err, 'subscriptions'); }
}

// ─── from a calculator configuration ───────────────────────────────────────

const sessionHeader = (req: Request) => req.get('x-pricing-session') || str(req.body?.sessionToken);

// GET /api/billing/configurations/:id
export async function getConfigurationHandler(req: Request, res: Response): Promise<void> {
  try {
    // Unclaimed + token → claim it first so it is priced for this workspace.
    const token = sessionHeader(req);
    if (token) await claimConfiguration(req.params.id, token, ws(req)).catch((err) => { if (!(err instanceof BillingError) || err.status !== 404) throw err; });
    res.json(await getConfiguration(req.params.id, { workspaceId: ws(req) }));
  } catch (err) { sendBillingError(res, err, 'configuration'); }
}

// POST /api/billing/configurations/:id/claim
export async function claimConfigurationHandler(req: Request, res: Response): Promise<void> {
  try {
    await claimConfiguration(req.params.id, sessionHeader(req), ws(req));
    await audit({ workspaceId: ws(req), actor: actor(req), action: 'pricing.configuration_claimed', targetType: 'PricingConfiguration', targetId: String(req.params.id) });
    res.json(await getConfiguration(req.params.id, { workspaceId: ws(req) }));
  } catch (err) { sendBillingError(res, err, 'configuration-claim'); }
}

// POST /api/billing/configurations/:id/start-trial
export async function startTrialFromConfiguration(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    if (!b.gateway) { res.status(400).json({ code: 'INVALID_INPUT', message: 'gateway is required' }); return; }
    await attachReferralAtPurchase(ws(req), b.referralCode, actor(req));
    res.status(201).json(await startTrialFrom(ws(req), actor(req), req.params.id, { gateway: String(b.gateway), mandateMethod: str(b.mandateMethod), sessionToken: sessionHeader(req), couponCode: b.couponCode }));
  } catch (err) { sendBillingError(res, err, 'configuration-trial'); }
}

// POST /api/billing/configurations/:id/start-free-trial
export async function startFreeTrialFromConfiguration(req: Request, res: Response): Promise<void> {
  try {
    res.status(201).json(await startFreeTrialFrom(ws(req), actor(req), req.params.id, { sessionToken: sessionHeader(req) }));
  } catch (err) { sendBillingError(res, err, 'configuration-free-trial'); }
}

// POST /api/billing/free-trial  { tierCode?, modules, seats, currency? } — a card-less trial without a saved configuration
export async function startFreeTrialDirect(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    const { startFreeTrial } = await import('../services/payments/trialService');
    res.status(201).json(await startFreeTrial(ws(req), actor(req), { tierCode: b.tierCode, modules: b.modules, seats: b.seats, currency: b.currency }));
  } catch (err) { sendBillingError(res, err, 'free-trial'); }
}

// POST /api/billing/configurations/:id/checkout
export async function checkoutFromConfiguration(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    if (!b.gateway) { res.status(400).json({ code: 'INVALID_INPUT', message: 'gateway is required' }); return; }
    await attachReferralAtPurchase(ws(req), b.referralCode, actor(req));
    res.status(201).json(await checkoutFrom(ws(req), actor(req), req.params.id, { gateway: String(b.gateway), mandateMethod: str(b.mandateMethod), sessionToken: sessionHeader(req), couponCode: b.couponCode }));
  } catch (err) { sendBillingError(res, err, 'configuration-checkout'); }
}

// POST /api/billing/verify-subscription
export async function verifySubscriptionHandler(req: Request, res: Response): Promise<void> {
  try { res.json(await verifySubscription(ws(req), req.body || {})); }
  catch (err) { sendBillingError(res, err, 'verify-subscription'); }
}

// ─── prepaid ───────────────────────────────────────────────────────────────

// POST /api/billing/orders — prepaid 12 / 24 / 36 months (also: { type: 'pay_now' } for a past-due monthly plan)
export async function createOrder(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    if (b.type === 'pay_now') { res.status(201).json(await payNow(ws(req), actor(req), { gateway: str(b.gateway) })); return; }
    // A renewal may omit seats / modules / tierCode: they default to the scheduled change, else the current plan (F05).
    const renewalDefaults = b.modules === undefined || b.modules === null;
    if ((!Array.isArray(b.modules) && !renewalDefaults) || !b.gateway || !isPrepaidTerm(b.termMonths)) {
      res.status(400).json({ code: 'INVALID_INPUT', message: 'seats, modules[], termMonths (12|24|36) and gateway are required (tierCode optional — Base by default); on a renewal seats and modules may be left out to keep your plan' });
      return;
    }
    await attachReferralAtPurchase(ws(req), b.referralCode, actor(req));
    res.status(201).json(await startPrepaidOrder(ws(req), actor(req), {
      tierCode: str(b.tierCode), modules: b.modules, seats: b.seats, termMonths: Number(b.termMonths), gateway: String(b.gateway), couponCode: str(b.couponCode), currency: str(b.currency),
    }));
  } catch (err) { sendBillingError(res, err, 'orders'); }
}

// ─── affiliate referral code at purchase ───────────────────────────────────

// GET /api/billing/referral — may this workspace add a referral code now, and if not, why
export async function referralStateHandler(req: Request, res: Response): Promise<void> {
  try { res.json(await getReferralState(ws(req))); }
  catch (err) { sendBillingError(res, err, 'referral-state'); }
}

// ─── usage add-ons ──────────────────────────────────────────────────────────

// GET /api/billing/addons — the packs on sale, whether this workspace can buy now, and what is running
export async function addOnsList(req: Request, res: Response): Promise<void> {
  try { res.json(await listAddOns(ws(req))); }
  catch (err) { sendBillingError(res, err, 'addons'); }
}

// POST /api/billing/addons/orders — { packCode, gateway? } → priced on the server, returns the checkout session
export async function addOnsOrder(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    if (!str(b.packCode) && !str(b.resource)) { res.status(400).json({ code: 'INVALID_INPUT', message: 'resource and quantity are required' }); return; }
    res.status(201).json(await startAddOnOrder(ws(req), actor(req), {
      packCode: str(b.packCode), resource: str(b.resource), quantity: b.quantity, months: b.months, gateway: str(b.gateway), currency: str(b.currency),
    }));
  } catch (err) { sendBillingError(res, err, 'addons-orders'); }
}

// POST /api/billing/addons/quote — { resource, quantity } → the price, worked out on the server
export async function addOnsQuote(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    if (!str(b.resource)) { res.status(400).json({ code: 'INVALID_INPUT', message: 'resource and quantity are required' }); return; }
    res.json(await quoteAddOn(ws(req), { resource: str(b.resource), quantity: b.quantity, months: b.months, currency: str(b.currency) }));
  } catch (err) { sendBillingError(res, err, 'addons-quote'); }
}

// GET /api/billing/subscriptions — one row per seat / module purchase, metrics, wallets, history
export async function subscriptionsDashboard(req: Request, res: Response): Promise<void> {
  try { res.json(await billingDashboard(ws(req))); } catch (err) { sendBillingError(res, err, 'subscriptions'); }
}

// GET /api/billing/purchases — the pool: main plan, extra purchases and add-ons, each with its own end date
export async function purchasesList(req: Request, res: Response): Promise<void> {
  try { res.json(await listPurchases(ws(req))); } catch (err) { sendBillingError(res, err, 'purchases'); }
}

// POST /api/billing/extra/quote — { seats, modules, termMonths } → priced at the chosen term and at every term
export async function extraQuote(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    res.json(await quoteExtra(ws(req), { seats: b.seats, modules: b.modules, termMonths: b.termMonths, currency: str(b.currency) }));
  } catch (err) { sendBillingError(res, err, 'extra-quote'); }
}

// POST /api/billing/renewal-bundle/quote — { plan?: { termMonths, seats?, modules? }, extra?: { seats, modules, termMonths } }
export async function renewalBundleQuote(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    res.json(await quoteRenewalBundle(ws(req), { plan: b.plan, extra: b.extra, currency: str(b.currency) }));
  } catch (err) { sendBillingError(res, err, 'renewal-bundle-quote'); }
}

// POST /api/billing/renewal-bundle/orders — the same body plus gateway? → ONE checkout session for the renewal and the extra
export async function renewalBundleOrder(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    res.status(201).json(await startRenewalBundle(ws(req), actor(req), { plan: b.plan, extra: b.extra, currency: str(b.currency), gateway: str(b.gateway) }));
  } catch (err) { sendBillingError(res, err, 'renewal-bundle-orders'); }
}

// POST /api/billing/extra/orders — { seats, modules, termMonths, gateway? } → checkout session for a new, separate purchase
export async function extraOrder(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    res.status(201).json(await startExtraOrder(ws(req), actor(req), { seats: b.seats, modules: b.modules, termMonths: b.termMonths, gateway: str(b.gateway), currency: str(b.currency) }));
  } catch (err) { sendBillingError(res, err, 'extra-orders'); }
}

// POST /api/billing/extra/subscriptions — { seats, modules, gateway?, mandateMethod? } → extra seats billed monthly on their own auto-pay
export async function extraMonthly(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    res.status(201).json(await startExtraMonthly(ws(req), actor(req), { seats: b.seats, modules: b.modules, gateway: str(b.gateway), mandateMethod: str(b.mandateMethod), currency: str(b.currency) }));
  } catch (err) { sendBillingError(res, err, 'extra-monthly'); }
}

// POST /api/billing/purchases/:id/cancel | /reactivate | /pay-now — act on ONE extra monthly purchase
export async function purchaseCancel(req: Request, res: Response): Promise<void> {
  try { res.json(await cancelSubscription(ws(req), actor(req), str(req.body?.reason), String(req.params.id))); } catch (err) { sendBillingError(res, err, 'purchase-cancel'); }
}
export async function purchaseReactivate(req: Request, res: Response): Promise<void> {
  try { res.json(await reactivateSubscription(ws(req), actor(req), String(req.params.id))); } catch (err) { sendBillingError(res, err, 'purchase-reactivate'); }
}
export async function purchasePayNow(req: Request, res: Response): Promise<void> {
  try { res.json(await payNow(ws(req), actor(req), { gateway: str(req.body?.gateway) }, String(req.params.id))); } catch (err) { sendBillingError(res, err, 'purchase-pay-now'); }
}

// POST /api/billing/demo/complete — demo payments only: the dummy window's "successful" / "failed" button
export async function demoComplete(req: Request, res: Response): Promise<void> {
  try { res.json(await completeDemoPayment(ws(req), actor(req), { reference: req.body?.reference, outcome: req.body?.outcome })); }
  catch (err) { sendBillingError(res, err, 'demo-complete'); }
}

// POST /api/billing/verify-order
export async function verifyOrderHandler(req: Request, res: Response): Promise<void> {
  try { res.json(await verifyOrder(ws(req), req.body || {})); }
  catch (err) { sendBillingError(res, err, 'verify-order'); }
}

// POST /api/billing/pay-now
export async function payNowHandler(req: Request, res: Response): Promise<void> {
  try { res.json(await payNow(ws(req), actor(req), { gateway: str(req.body?.gateway) })); }
  catch (err) { sendBillingError(res, err, 'pay-now'); }
}

// ─── changes ───────────────────────────────────────────────────────────────

function changeInput(req: Request, res: Response): { tierCode?: string; modules: unknown; seats?: unknown } | null {
  const b = req.body || {};
  if (!Array.isArray(b.modules)) { res.status(400).json({ code: 'INVALID_INPUT', message: 'modules[] is required (tierCode and seats optional — omitted = keep current)' }); return null; }
  return { tierCode: str(b.tierCode), modules: b.modules, seats: b.seats };
}

// POST /api/billing/change-plan/preview
export async function changePreview(req: Request, res: Response): Promise<void> {
  try {
    const input = changeInput(req, res);
    if (input) res.json(await previewChange(ws(req), input));
  } catch (err) { sendBillingError(res, err, 'change-plan/preview'); }
}

// POST /api/billing/change-plan
export async function changeConfirm(req: Request, res: Response): Promise<void> {
  try {
    const input = changeInput(req, res);
    if (input) res.json(await changePlan(ws(req), actor(req), { ...input, gateway: str(req.body?.gateway) }));
  } catch (err) { sendBillingError(res, err, 'change-plan'); }
}

// DELETE /api/billing/change-plan
export async function changeCancel(req: Request, res: Response): Promise<void> {
  try { res.json(await cancelScheduledChange(ws(req), actor(req))); }
  catch (err) { sendBillingError(res, err, 'change-plan/cancel'); }
}

// POST /api/billing/cancel-subscription
export async function cancel(req: Request, res: Response): Promise<void> {
  try { res.json(await cancelSubscription(ws(req), actor(req), req.body?.reason ? String(req.body.reason).slice(0, 500) : undefined)); }
  catch (err) { sendBillingError(res, err, 'cancel'); }
}

// POST /api/billing/reactivate
export async function reactivate(req: Request, res: Response): Promise<void> {
  try { res.json(await reactivateSubscription(ws(req), actor(req))); }
  catch (err) { sendBillingError(res, err, 'reactivate'); }
}

// POST /api/billing/payment-method — set up auto-pay again / switch gateway / move a legacy plan onto our engine
export async function paymentMethod(req: Request, res: Response): Promise<void> {
  try {
    if (!req.body?.gateway) { res.status(400).json({ code: 'INVALID_INPUT', message: 'gateway is required' }); return; }
    res.json(await setupAutoPay(ws(req), actor(req), { gateway: String(req.body.gateway), method: str(req.body.mandateMethod) }));
  } catch (err) { sendBillingError(res, err, 'payment-method'); }
}

// ─── invoices ──────────────────────────────────────────────────────────────

// GET /api/billing/invoices
export async function listInvoices(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const filter = { workspaceId: ws(req) };
    const [items, total] = await Promise.all([
      BillingInvoice.find(filter).sort({ issueDate: -1 }).skip((page - 1) * limit).limit(limit)
        .select('kind status number issueDate currency discountMinor couponCode taxableMinor cgstMinor sgstMinor igstMinor totalMinor supplyType originalInvoiceId pdf.generatedAt').lean(),
      BillingInvoice.countDocuments(filter),
    ]);
    res.json({ items: items.map((i: any) => ({ ...i, pdfReady: !!i.pdf?.generatedAt, pdf: undefined })), total, page, limit });
  } catch (err) { sendBillingError(res, err, 'invoices'); }
}

async function findInvoice(req: Request, res: Response) {
  if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) { res.status(400).json({ message: 'Invalid id' }); return null; }
  const inv = await BillingInvoice.findOne({ _id: req.params.id, workspaceId: ws(req) });
  if (!inv) { res.status(404).json({ message: 'Invoice not found' }); return null; }
  return inv;
}

// GET /api/billing/invoices/:id/download — short-lived signed URL to the stored PDF
export async function invoiceDownload(req: Request, res: Response): Promise<void> {
  try {
    const inv = await findInvoice(req, res);
    if (!inv) return;
    const url = await invoiceDownloadUrl(inv);
    if (url) { res.json({ url, expiresInSeconds: 300, fileName: `${inv.number.replace(/\//g, '-')}.pdf` }); return; }
    await enqueueOutbox({ type: 'invoice_pdf', dedupeKey: `invoice_pdf:${inv._id}`, workspaceId: inv.workspaceId, payload: { invoiceId: String(inv._id) } });
    kickOutbox();
    res.status(202).json({ pending: true, message: 'The PDF is being prepared — try again in a few seconds.', fallbackUrl: `/api/billing/invoices/${inv._id}/pdf` });
  } catch (err) { sendBillingError(res, err, 'invoice-download'); }
}

// GET /api/billing/invoices/:id/pdf — streamed render (fallback while the stored PDF isn't ready)
export async function invoicePdf(req: Request, res: Response): Promise<void> {
  try {
    const inv = await findInvoice(req, res);
    if (!inv) return;
    const url = await invoiceDownloadUrl(inv);
    if (url) { res.redirect(302, url); return; }
    streamBillingInvoicePdf(res, inv);
  } catch (err) { sendBillingError(res, err, 'invoice-pdf'); }
}

// GET /api/billing/invoices/:id/file[?download=1] — the PDF bytes behind the auth header, for the in-app
// preview (inline) and the Download button (attachment). Unlike /download it never depends on a signed S3 URL.
export async function invoiceFile(req: Request, res: Response): Promise<void> {
  try {
    const inv = await findInvoice(req, res);
    if (!inv) return;
    const bytes = await invoiceFileBytes(inv);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${invoiceFileName(inv)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Length', String(bytes.length));
    res.end(bytes);
  } catch (err) { sendBillingError(res, err, 'invoice-file'); }
}

// POST /api/billing/payments/:id/invoice — the invoice for one paid payment, issuing it now if it was held back
// (e.g. the seller details weren't complete when the money arrived). Idempotent.
export async function paymentInvoice(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) { res.status(400).json({ message: 'Invalid id' }); return; }
    const pay = await BillingPayment.findOne({ _id: req.params.id, workspaceId: ws(req) }).select('billingInvoiceId status needsReview').lean();
    if (!pay) { res.status(404).json({ message: 'Payment not found' }); return; }
    if (pay.billingInvoiceId) {
      const have = await BillingInvoice.findOne({ _id: pay.billingInvoiceId, workspaceId: ws(req) }).select('number').lean();
      res.json({ invoiceId: String(pay.billingInvoiceId), number: have?.number });
      return;
    }
    if (pay.needsReview || !['captured', 'refunded', 'partially_refunded', 'disputed'].includes(pay.status)) {
      res.status(409).json({ code: 'NO_INVOICE_FOR_PAYMENT', message: 'An invoice is issued once a payment has been received and confirmed.' });
      return;
    }
    const inv = await issueInvoiceForPayment(pay._id);
    if (!inv) { res.status(409).json({ code: 'INVOICE_NOT_READY', message: 'Your invoice is being prepared. Please try again in a little while.' }); return; }
    res.json({ invoiceId: String(inv._id), number: inv.number });
  } catch (err) { sendBillingError(res, err, 'payment-invoice'); }
}

// ─── refund requests ───────────────────────────────────────────────────────

// POST /api/billing/refund-requests
export async function createRefundRequest(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = ws(req);
    const b = req.body || {};
    const reason = String(b.reason || '').trim();
    if (!mongoose.Types.ObjectId.isValid(String(b.paymentId)) || !reason) { res.status(400).json({ code: 'INVALID_INPUT', message: 'paymentId and reason are required' }); return; }
    const payment = await BillingPayment.findOne({ _id: b.paymentId, workspaceId });
    if (!payment) { res.status(404).json({ code: 'PAYMENT_NOT_FOUND', message: 'Payment not found' }); return; }
    if (!['captured', 'partially_refunded'].includes(payment.status)) { res.status(422).json({ code: 'NOT_REFUNDABLE', message: `A ${payment.status} payment can't be refunded` }); return; }
    const refundable = payment.amountMinor - (payment.refundedMinor || 0);
    let amountMinor: number | null = null;
    if (b.amountMinor !== undefined && b.amountMinor !== null) {
      amountMinor = Math.round(Number(b.amountMinor));
      if (!(amountMinor > 0 && amountMinor <= refundable)) { res.status(422).json({ code: 'INVALID_REFUND_AMOUNT', message: `Amount must be between 1 and ${refundable}`, refundable }); return; }
    }
    let name: string | undefined;
    if ((req as any).accountType === 'member') name = (await TeamMember.findById((req as any).userId).select('name').lean() as any)?.name;
    else name = (await User.findById(workspaceId).select('name').lean() as any)?.name;
    let rr;
    try {
      rr = await RefundRequest.create({ workspaceId, paymentId: payment._id, amountMinor, currency: payment.currency, reason: reason.slice(0, 1000), requestedBy: actor(req), requestedByName: name });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) { res.status(409).json({ code: 'REQUEST_OPEN', message: 'A refund request for this payment is already open' }); return; }
      throw err;
    }
    await audit({ workspaceId, actor: actor(req), action: 'refund_request.created', targetType: 'RefundRequest', targetId: String(rr._id), after: { paymentId: String(payment._id), amountMinor, reason } });
    await sendBillingAlert('Refund requested', `Workspace ${workspaceId} asked for a refund of ${amountMinor ?? refundable} (minor units, ${payment.currency}) on payment ${payment.gatewayPaymentId}: "${reason.slice(0, 300)}". Review it in SuperAdmin → Billing → Refund requests.`);
    res.status(201).json({ request: rr });
  } catch (err) { sendBillingError(res, err, 'refund-requests'); }
}

// GET /api/billing/refund-requests
export async function listRefundRequests(req: Request, res: Response): Promise<void> {
  try {
    const items = await RefundRequest.find({ workspaceId: ws(req) }).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ items });
  } catch (err) { sendBillingError(res, err, 'refund-requests'); }
}
