import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Plan from '../models/Plan';
import Subscription from '../models/Subscription';
import BillingPayment from '../models/BillingPayment';
import BillingInvoice from '../models/BillingInvoice';
import PaymentGatewayConfig from '../models/PaymentGatewayConfig';
import PaymentWebhookEvent from '../models/PaymentWebhookEvent';
import BillingAuditLog from '../models/BillingAuditLog';
import User from '../models/User';
import BillingModule from '../models/BillingModule';
import Coupon, { COUPON_SCOPES } from '../models/Coupon';
import CouponRedemption from '../models/CouponRedemption';
import RefundRequest from '../models/RefundRequest';
import { sanitiseCalculatorPage, DEFAULT_CALCULATOR_PAGE, MAX_BUNDLES, MAX_BADGES, badgeOf, badgesOf } from '../services/payments/calculatorPage';
import PricingSettings from '../models/PricingSettings';
import SalesRequest, { SALES_REQUEST_STATUSES } from '../models/SalesRequest';
import PricingEvent from '../models/PricingEvent';
import PricingConfiguration from '../models/PricingConfiguration';
import { FEATURE_KEYS, FEATURES, BILLING_CURRENCIES, PlanLimitsDoc, BASE_TIER, PLAN_TIERS, RESERVED_TIER_CODES, TIER_CODE_RE } from '../config/plans';
import { getPricingSettings, invalidatePricingSettings, bumpPricingVersion } from '../services/payments/pricingSettings';
import { syncRunningTrials } from '../services/payments/trialService';
import { MODULE_DEFS, MODULE_KEYS, isModuleKey } from '../config/billingModules';
import { GLOBAL_MODULES, GLOBAL_MODULE_KEYS, GLOBAL_PART_KEYS, applySwitch, expandOff, switchLabel } from '../config/globalModules';
import ModuleSwitchRule from '../models/ModuleSwitchRule';
import AdminStaff from '../models/AdminStaff';
import { invalidateSwitchRules } from '../services/workspaceSwitch';
import { storedOff } from '../services/payments/moduleSwitch';
import { cleanTerms, termsOrAll } from '../config/addOns';
import { GATEWAY_CODES, CHECKOUT_GATEWAYS, isGatewayCode, paymentsMode, demoPaymentsEnabled, appHost } from '../config/payments';
import { invalidatePlanCache, getPlans, getEntitlements } from '../services/entitlementService';
import { superadminOverride, recordManualPayment, OverrideAction, cancelSubscription, repriceSubscription, repriceAll, cancelReprice } from '../services/payments/subscriptionService';
import { refundPayment, approveReviewedPayment } from '../services/payments/paymentService';
import { adminWorkspaceDashboard, adminCancelExtra, adminReactivateExtra, adminEndExtra, adminGrantExtra } from '../services/payments/adminBillingService';
import { checkSellerProfile } from '../utils/sellerProfileValidation';
import { getSellerProfile, missingSellerFields, issuePendingInvoices, streamBillingInvoicePdf, invoiceDownloadUrl } from '../services/payments/invoiceService';
import { audit, superadminActor, refreshBillingCache, notifyOwner, money } from '../services/payments/billingSupport';
import { gatewayHealthSnapshot, resetGatewayHealth } from '../services/payments/health';
import { getAdapter, realAdapter, gatewayConfigured } from '../services/payments/gatewayRegistry';
import { resolveContext } from '../services/payments/credentials';
import { invalidateModuleCache } from '../services/payments/catalogService';
import { allTermOffers, definedTerms, freeTrialOf } from '../services/payments/pricingSettings';
import { invalidateModuleSwitch } from '../services/payments/moduleSwitch';
import { invalidateAllEntitlements } from '../services/entitlementService';
import { invalidateAddOnPricing } from '../services/payments/addOnPricing';
import AddOnPricing from '../models/AddOnPricing';
import { DEFAULT_TERM_OFFERS } from '../models/PricingSettings';
import { normaliseCode } from '../services/payments/couponService';
import { requeueWebhookEvent } from '../services/payments/webhookQueue';
import { sendBillingError } from './billing';

const actor = (req: Request) => superadminActor((req as any).userId);
const oid = (v: unknown) => mongoose.Types.ObjectId.isValid(String(v));

// ─── plans ─────────────────────────────────────────────────────────────────

export async function saListPlans(_req: Request, res: Response): Promise<void> {
  try {
    res.json({
      plans: await Plan.find({}).sort({ sortOrder: 1 }).lean(),
      featureKeys: FEATURE_KEYS,
      features: FEATURES.map((f) => ({ key: f.key, label: f.label, module: f.module })),
    });
  } catch (err) { sendBillingError(res, err, 'sa/plans'); }
}

const LIMIT_KEYS: Array<keyof PlanLimitsDoc> = ['seats', 'storageBytes', 'emailCredits', 'whatsappCredits', 'aiCredits', 'maxProjects', 'maxActiveTasks', 'maxDealPipelines', 'maxForms', 'timeTracking', 'exportEnabled'];

/** A discount as a percent, 0–95 with at most 2 decimals; null when it isn't one. */
function discountInput(v: unknown): number | null {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 95) return null;
  return Math.round(n * 100) / 100;
}

const slugOf = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);

/**
 * Create a usage tier (SuperAdmin). Body: { name, code?, description?, limits? { aiCredits, emailCredits, storageBytes,
 * whatsappCredits, … }, prices? { INR?, USD? } (monthly, minor units), discountPercent?, trialDays?, sortOrder?, isPublic? }.
 * The tier is on sale in a currency once it has a price there.
 */
export async function saCreatePlan(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (name.length < 2 || name.length > 40) { res.status(400).json({ message: 'Give the tier a name of 2–40 characters', field: 'name' }); return; }
    const code = String(b.code || slugOf(name)).trim().toLowerCase();
    if (!TIER_CODE_RE.test(code)) { res.status(400).json({ message: 'The code must be 2–30 lowercase letters, numbers, “-” or “_”, starting with a letter', field: 'code' }); return; }
    if (RESERVED_TIER_CODES.includes(code)) { res.status(422).json({ message: `“${code}” is reserved — pick another code`, field: 'code' }); return; }
    if (await Plan.exists({ code })) { res.status(409).json({ message: `A tier with the code “${code}” already exists`, field: 'code' }); return; }

    const discount = b.discountPercent === undefined ? 0 : discountInput(b.discountPercent);
    if (discount === null) { res.status(400).json({ message: 'discountPercent must be a number from 0 to 95', field: 'discountPercent' }); return; }
    const trialDays = b.trialDays === undefined ? 30 : Number(b.trialDays);
    if (!(trialDays >= 0 && trialDays <= 365)) { res.status(400).json({ message: 'trialDays must be 0–365', field: 'trialDays' }); return; }

    const limits: Record<string, unknown> = {
      seats: null, storageBytes: null, emailCredits: null, whatsappCredits: null, aiCredits: null,
      maxProjects: null, maxActiveTasks: null, maxDealPipelines: null, maxForms: null, timeTracking: true, exportEnabled: true,
    };
    for (const k of LIMIT_KEYS) {
      const v = b.limits?.[k];
      if (v === undefined) continue;
      if (k === 'timeTracking' || k === 'exportEnabled') limits[k] = !!v;
      else if (v === null) limits[k] = null;
      else if (Number.isFinite(Number(v)) && Number(v) >= 0) limits[k] = Number(v);
      else { res.status(400).json({ message: `${k} must be a non-negative number or empty`, field: k }); return; }
    }
    // A paid tier is only useful with a usage allowance: require the four numbers customers compare.
    for (const k of ['aiCredits', 'emailCredits', 'storageBytes', 'whatsappCredits'] as const) {
      if (limits[k] === null) { res.status(400).json({ message: 'Set AI credits, emails, storage and WhatsApp for the tier', field: k }); return; }
    }

    const prices: any[] = [];
    for (const currency of BILLING_CURRENCIES) {
      const raw = b.prices?.[currency];
      if (raw === undefined || raw === null || raw === '') continue;
      const minor = Math.round(Number(raw));
      if (!Number.isFinite(minor) || minor < 0) { res.status(400).json({ message: `The ${currency} price must be an amount in minor units, 0 or more`, field: `prices.${currency}` }); return; }
      prices.push({ priceId: `${code}_month_${currency}_v1`, interval: 'month', currency, amountMinor: minor, version: 1, isActive: true, createdAt: new Date() });
    }
    const last = await Plan.findOne({ code: { $nin: ['free', 'enterprise'] } }).sort({ sortOrder: -1 }).select('sortOrder').lean();
    const plan = await Plan.create({
      code, name, description: b.description ? String(b.description).slice(0, 300) : undefined,
      sortOrder: b.sortOrder !== undefined ? Number(b.sortOrder) || 0 : (last?.sortOrder ?? 4) + 1,
      isPublic: b.isPublic === undefined ? true : !!b.isPublic,
      discountPercent: discount, trialDays, limits, features: [...FEATURE_KEYS], prices,
    });
    invalidatePlanCache();
    const pricingVersion = await bumpPricingVersion(actor(req), `usage tier “${name}” created`);
    await audit({ actor: actor(req), action: 'plan.created', targetType: 'Plan', targetId: code, after: plan.toObject() });
    res.status(201).json({ plan, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/plan-create'); }
}

/**
 * Delete a tier you created. Built-in tiers can't be deleted (hide them with isPublic: false), and a tier that
 * any workspace has ever bought is only hidden — its history must keep pointing at it.
 */
export async function saDeletePlan(req: Request, res: Response): Promise<void> {
  try {
    const code = String(req.params.code).toLowerCase();
    const plan = await Plan.findOne({ code });
    if (!plan) { res.status(404).json({ message: 'Tier not found' }); return; }
    if ((PLAN_TIERS as readonly string[]).includes(code)) { res.status(422).json({ code: 'BUILT_IN_TIER', message: 'Built-in tiers can’t be deleted. Hide the tier instead.' }); return; }
    if (await Subscription.exists({ $or: [{ planCode: code }, { 'pendingChange.planCode': code }] })) {
      plan.isPublic = false;
      await plan.save();
      invalidatePlanCache();
      await audit({ actor: actor(req), action: 'plan.hidden', targetType: 'Plan', targetId: code });
      res.json({ deleted: false, hidden: true, message: 'Customers have bought this tier, so it was hidden from sale instead of deleted.' });
      return;
    }
    await Plan.deleteOne({ code });
    invalidatePlanCache();
    const pricingVersion = await bumpPricingVersion(actor(req), `usage tier “${plan.name}” deleted`);
    await audit({ actor: actor(req), action: 'plan.deleted', targetType: 'Plan', targetId: code, before: plan.toObject() });
    res.json({ deleted: true, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/plan-delete'); }
}

export async function saUpdatePlan(req: Request, res: Response): Promise<void> {
  try {
    const plan = await Plan.findOne({ code: String(req.params.code).toLowerCase() });
    if (!plan) { res.status(404).json({ message: 'Plan not found' }); return; }
    const before = plan.toObject();
    const b = req.body || {};
    if (plan.code === BASE_TIER && b.isPublic === false) { res.status(422).json({ code: 'BASE_TIER_REQUIRED', message: 'The Base tier is included with every plan and can’t be hidden' }); return; }
    if (b.name !== undefined) plan.name = String(b.name).trim();
    if (b.description !== undefined) plan.description = String(b.description);
    if (b.isPublic !== undefined) plan.isPublic = !!b.isPublic;
    if (b.sortOrder !== undefined) plan.sortOrder = Number(b.sortOrder) || 0;
    let discountChanged = false;
    if (b.discountPercent !== undefined) {
      const d = discountInput(b.discountPercent);
      if (d === null) { res.status(400).json({ message: 'discountPercent must be a number from 0 to 95', field: 'discountPercent' }); return; }
      discountChanged = d !== (plan.discountPercent || 0);
      plan.discountPercent = d;
    }
    if (b.trialDays !== undefined) {
      const d = Number(b.trialDays);
      if (!(d >= 0 && d <= 365)) { res.status(400).json({ message: 'trialDays must be 0–365' }); return; }
      plan.trialDays = d;
    }
    if (b.limits && typeof b.limits === 'object') {
      for (const k of LIMIT_KEYS) {
        if (b.limits[k] === undefined) continue;
        const v = b.limits[k];
        if (k === 'timeTracking' || k === 'exportEnabled') (plan.limits as any)[k] = !!v;
        else if (v === null) (plan.limits as any)[k] = null;
        else if (Number.isFinite(Number(v)) && Number(v) >= 0) (plan.limits as any)[k] = Number(v);
        else { res.status(400).json({ message: `limits.${k} must be a non-negative number or null` }); return; }
      }
      plan.markModified('limits');
    }
    if (Array.isArray(b.features)) {
      const bad = b.features.filter((f: string) => !FEATURE_KEYS.includes(f));
      if (bad.length) { res.status(400).json({ message: `Unknown features: ${bad.join(', ')}`, featureKeys: FEATURE_KEYS }); return; }
      plan.features = b.features;
    }
    await plan.save();
    invalidatePlanCache();
    // Usage / limits are part of what a price buys → new pricing version.
    const pricingVersion = (b.limits && typeof b.limits === 'object') || discountChanged
      ? await bumpPricingVersion(actor(req), discountChanged ? `${plan.code} tier discount → ${plan.discountPercent}%` : `${plan.code} tier limits changed`)
      : undefined;
    await audit({ actor: actor(req), action: 'plan.updated', targetType: 'Plan', targetId: plan.code, before, after: plan.toObject() });
    res.json({ plan, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/plan-update'); }
}

function priceInput(req: Request, res: Response): { currency: 'INR' | 'USD'; monthlyMinor: number } | null {
  const currency = String(req.body?.currency || '');
  const raw = req.body?.monthlyMinor ?? req.body?.amountMinor;
  const monthlyMinor = Math.round(Number(raw));
  if (req.body?.interval && req.body.interval !== 'month') {
    res.status(400).json({ message: 'Prices are monthly (billing v2). Prepaid = monthly × 12 / 24 / 36.' });
    return null;
  }
  if (!(BILLING_CURRENCIES as readonly string[]).includes(currency) || !Number.isFinite(monthlyMinor) || monthlyMinor < 0 || raw === undefined) {
    res.status(400).json({ message: 'currency (INR|USD) and monthlyMinor (GST-exclusive, minor units, ≥ 0) are required' });
    return null;
  }
  return { currency: currency as 'INR' | 'USD', monthlyMinor };
}

/**
 * Set a tier's MONTHLY price (SuperAdmin only). Adds a new version and
 * deactivates the previous one for that currency. Existing subscribers keep
 * their snapshot price until moved with POST /subscriptions/:id/reprice.
 */
export async function saSetPlanPrice(req: Request, res: Response): Promise<void> {
  try {
    const plan = await Plan.findOne({ code: String(req.params.code).toLowerCase() });
    if (!plan) { res.status(404).json({ message: 'Plan not found' }); return; }
    if (plan.code === BASE_TIER) { res.status(422).json({ code: 'BASE_TIER_FREE', message: 'The Base tier is always included at no cost — edit its credits and storage instead (PUT /plans/base)' }); return; }
    if (plan.code === 'free') { res.status(422).json({ code: 'FREE_PLAN', message: 'The Free plan has no price' }); return; }
    const input = priceInput(req, res);
    if (!input) return;
    const same = plan.prices.filter((p) => (p.interval || 'month') === 'month' && p.currency === input.currency);
    const version = plan.prices.filter((p) => p.currency === input.currency).reduce((m, p) => Math.max(m, p.version), 0) + 1;
    const before = same.find((p) => p.isActive);
    same.forEach((p) => { p.isActive = false; });
    plan.prices.push({ priceId: `${plan.code}_month_${input.currency}_v${version}`, interval: 'month', currency: input.currency, amountMinor: input.monthlyMinor, version, isActive: true, createdAt: new Date() } as any);
    plan.markModified('prices');
    await plan.save();
    invalidatePlanCache();
    const pricingVersion = await bumpPricingVersion(actor(req), `${plan.code} tier ${input.currency} → ${money(input.monthlyMinor, input.currency)}/month`);
    await audit({ actor: actor(req), action: 'plan.price_set', targetType: 'Plan', targetId: plan.code, before: before ? { amountMinor: before.amountMinor, version: before.version } : undefined, after: { currency: input.currency, monthlyMinor: input.monthlyMinor, version, pricingVersion } });
    res.status(201).json({ plan, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/plan-price'); }
}

/** Legacy alias (POST /plans/:code/prices). */
export const saAddPrice = saSetPlanPrice;

// ─── modules ───────────────────────────────────────────────────────────────

export async function saListModules(_req: Request, res: Response): Promise<void> {
  try {
    const rows = await BillingModule.find({}).sort({ sortOrder: 1 }).lean();
    res.json({ modules: rows, definitions: MODULE_DEFS.map((d) => ({ key: d.key, name: d.name, availability: d.availability, routes: d.routes.map(String) })) });
  } catch (err) { sendBillingError(res, err, 'sa/modules'); }
}

export async function saUpdateModule(req: Request, res: Response): Promise<void> {
  try {
    const key = String(req.params.key);
    if (!isModuleKey(key)) { res.status(404).json({ message: 'Unknown module' }); return; }
    const mod = await BillingModule.findOne({ key });
    if (!mod) { res.status(404).json({ message: 'Module not found' }); return; }
    const before = mod.toObject();
    const b = req.body || {};
    if (b.name !== undefined) mod.name = String(b.name).trim();
    if (b.description !== undefined) mod.description = String(b.description);
    if (b.isActive !== undefined) mod.isActive = !!b.isActive;
    let switchChanged = false;
    if (b.platformEnabled !== undefined) { switchChanged = (mod.platformEnabled !== false) !== !!b.platformEnabled; mod.platformEnabled = !!b.platformEnabled; }
    if (b.sortOrder !== undefined) mod.sortOrder = Number(b.sortOrder) || 0;
    let moduleDiscountChanged = false;
    if (b.discountPercent !== undefined) {
      const d = discountInput(b.discountPercent);
      if (d === null) { res.status(400).json({ message: 'discountPercent must be a number from 0 to 95', field: 'discountPercent' }); return; }
      moduleDiscountChanged = d !== (mod.discountPercent || 0);
      mod.discountPercent = d;
    }
    let termsChanged = false;
    if (b.allowedTerms !== undefined) {
      const terms = cleanTerms(b.allowedTerms);
      const exist = definedTerms(await getPricingSettings());
      if (!terms) { res.status(400).json({ message: 'Choose at least one billing term', field: 'allowedTerms' }); return; }
      if (terms.some((t) => !exist.includes(t))) { res.status(400).json({ message: 'One of those durations doesn’t exist. Create it in Billing terms first.', field: 'allowedTerms' }); return; }
      termsChanged = JSON.stringify(termsOrAll(mod.allowedTerms, exist)) !== JSON.stringify(terms);
      mod.allowedTerms = terms;
    }
    if (b.availability !== undefined) {
      if (!['live', 'coming_soon'].includes(b.availability)) { res.status(400).json({ message: 'availability must be live or coming_soon' }); return; }
      mod.availability = b.availability;
    }
    await mod.save();
    invalidateModuleCache();
    if (switchChanged) { invalidateModuleSwitch(); invalidateAllEntitlements(); }
    const sellable = b.availability !== undefined || b.isActive !== undefined || termsChanged || switchChanged;
    const pricingVersion = moduleDiscountChanged
      ? await bumpPricingVersion(actor(req), `${key} module discount → ${mod.discountPercent}%`)
      : termsChanged ? await bumpPricingVersion(actor(req), `${key} module billing terms → ${termsOrAll(mod.allowedTerms, definedTerms(await getPricingSettings())).join(', ')}`)
      : sellable ? await bumpPricingVersion(actor(req), switchChanged ? `${key} module ${mod.platformEnabled === false ? 'switched off for everyone' : 'switched on for everyone'}` : `${key} module ${mod.isActive ? mod.availability : 'inactive'}`) : undefined;
    await audit({ actor: actor(req), action: 'module.updated', targetType: 'BillingModule', targetId: key, before, after: mod.toObject() });
    res.json({ module: mod, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/module-update'); }
}

/** Set a module's MONTHLY price (SuperAdmin only, versioned like tier prices). */
export async function saSetModulePrice(req: Request, res: Response): Promise<void> {
  try {
    const key = String(req.params.key);
    if (!isModuleKey(key)) { res.status(404).json({ message: 'Unknown module' }); return; }
    const mod = await BillingModule.findOne({ key });
    if (!mod) { res.status(404).json({ message: 'Module not found' }); return; }
    const input = priceInput(req, res);
    if (!input) return;
    const same = mod.prices.filter((p) => p.currency === input.currency);
    const version = same.reduce((m, p) => Math.max(m, p.version), 0) + 1;
    const before = same.find((p) => p.isActive);
    same.forEach((p) => { p.isActive = false; });
    mod.prices.push({ priceId: `${key}_${input.currency}_v${version}`, currency: input.currency, amountMinor: input.monthlyMinor, version, isActive: true, createdAt: new Date() } as any);
    mod.markModified('prices');
    await mod.save();
    invalidateModuleCache();
    const pricingVersion = await bumpPricingVersion(actor(req), `${key} module ${input.currency} → ${money(input.monthlyMinor, input.currency)}/month`);
    await audit({ actor: actor(req), action: 'module.price_set', targetType: 'BillingModule', targetId: key, before: before ? { amountMinor: before.amountMinor, version: before.version } : undefined, after: { currency: input.currency, monthlyMinor: input.monthlyMinor, version, pricingVersion } });
    res.status(201).json({ module: mod, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/module-price'); }
}

// ─── pricing settings: seats, seat price, pricing version (pricing v3) ─────

export async function saGetPricingSettings(_req: Request, res: Response): Promise<void> {
  try {
    const s = await getPricingSettings(true);
    const o = s.toObject();
    res.json({ settings: { ...o, termOffers: allTermOffers(s), versionHistory: (o.versionHistory || []).slice(-50).reverse() } });
  } catch (err) { sendBillingError(res, err, 'sa/pricing-settings'); }
}

export async function saUpdatePricingSettings(req: Request, res: Response): Promise<void> {
  try {
    const s = await getPricingSettings(true);
    const before = { minSeats: s.minSeats, maxSeats: s.maxSeats, configurationTtlDays: s.configurationTtlDays };
    const b = req.body || {};
    const next = { ...before };
    for (const k of ['minSeats', 'maxSeats', 'configurationTtlDays'] as const) {
      if (b[k] === undefined) continue;
      const v = Number(b[k]);
      if (!Number.isInteger(v) || v < 1) { res.status(400).json({ message: `${k} must be a whole number ≥ 1` }); return; }
      next[k] = v;
    }
    if (next.maxSeats > 100_000) { res.status(400).json({ message: 'maxSeats must be ≤ 100000' }); return; }
    if (next.configurationTtlDays > 90) { res.status(400).json({ message: 'configurationTtlDays must be ≤ 90' }); return; }
    if (next.minSeats > next.maxSeats) { res.status(400).json({ message: 'minSeats cannot be more than maxSeats' }); return; }
    const $set: Record<string, unknown> = { ...next };
    const notes: string[] = [];
    if (b.seatDiscountPercent !== undefined) {
      const d = discountInput(b.seatDiscountPercent);
      if (d === null) { res.status(400).json({ message: 'seatDiscountPercent must be a number from 0 to 95', field: 'seatDiscountPercent' }); return; }
      if (d !== (s.seatDiscountPercent || 0)) notes.push(`seat discount → ${d}%`);
      $set.seatDiscountPercent = d;
    }
    if (b.maxCombinedDiscountPercent !== undefined) {
      const n = Number(b.maxCombinedDiscountPercent);
      if (!Number.isInteger(n) || n < 1 || n > 100) { res.status(400).json({ message: 'The maximum combined discount must be a whole number from 1 to 100 (100 = no cap)', field: 'maxCombinedDiscountPercent' }); return; }
      if (n !== ((s as any).maxCombinedDiscountPercent ?? 100)) notes.push(`max combined discount → ${n}%`);
      $set.maxCombinedDiscountPercent = n;
    }
    if (b.termOffers !== undefined) {
      if (!Array.isArray(b.termOffers)) { res.status(400).json({ message: 'termOffers must be a list', field: 'termOffers' }); return; }
      const current = allTermOffers(s);
      const offers = current.map((o) => ({ ...o }));
      for (const row of b.termOffers) {
        const target = offers.find((o) => o.termMonths === Number(row?.termMonths));
        if (!target) { res.status(400).json({ message: 'That duration doesn’t exist. Add it first.', field: 'termOffers' }); return; }
        if (row.discountPercent !== undefined) {
          const d = discountInput(row.discountPercent);
          if (d === null) { res.status(400).json({ message: `The ${target.termMonths}-month discount must be a number from 0 to 95`, field: 'termOffers' }); return; }
          target.discountPercent = d;
        }
        if (row.badge !== undefined) {
          const badge = String(row.badge || '').trim();
          if (badge.length > 24) { res.status(400).json({ message: 'A badge can be at most 24 characters', field: 'termOffers' }); return; }
          target.badge = badge || undefined;
        }
      }
      for (const o of offers) {
        const was = current.find((c) => c.termMonths === o.termMonths)!;
        if (o.discountPercent !== was.discountPercent) notes.push(`${o.termMonths === 1 ? 'monthly' : `${o.termMonths}-month`} discount → ${o.discountPercent}%`);
      }
      $set.termOffers = offers;
    }
    await PricingSettings.updateOne({ key: 'global' }, { $set });
    invalidatePricingSettings();
    const seatsChanged = next.minSeats !== before.minSeats || next.maxSeats !== before.maxSeats;
    const changes = [...(seatsChanged ? [`seats ${next.minSeats}–${next.maxSeats}`] : []), ...notes];
    const pricingVersion = changes.length ? await bumpPricingVersion(actor(req), changes.join('; ')) : undefined;
    await audit({ actor: actor(req), action: 'pricing.settings_updated', targetType: 'PricingSettings', targetId: 'global', before, after: $set });
    res.json({ settings: { ...next, seatDiscountPercent: $set.seatDiscountPercent ?? s.seatDiscountPercent ?? 0, termOffers: $set.termOffers ?? allTermOffers(s) }, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/pricing-settings-update'); }
}

const BUILT_IN_TERMS: readonly number[] = DEFAULT_TERM_OFFERS.map((o) => o.termMonths);

/** POST /api/superadmin/billing/pricing-settings/terms { termMonths, discountPercent?, badge? } — create a duration (for example 6 months). */
export async function saAddTerm(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    const months = Number(b.termMonths);
    if (!Number.isInteger(months) || months < 2 || months > 120) { res.status(400).json({ message: 'A duration is a whole number of months from 2 to 120', field: 'termMonths' }); return; }
    const s = await getPricingSettings(true);
    if (definedTerms(s).includes(months)) { res.status(409).json({ message: `A ${months}-month duration already exists`, field: 'termMonths' }); return; }
    const d = b.discountPercent === undefined || b.discountPercent === '' ? 0 : discountInput(b.discountPercent);
    if (d === null) { res.status(400).json({ message: 'The discount must be a number from 0 to 95', field: 'discountPercent' }); return; }
    const badge = String(b.badge || '').trim();
    if (badge.length > 24) { res.status(400).json({ message: 'A badge can be at most 24 characters', field: 'badge' }); return; }
    const offers = allTermOffers(s).map((o) => ({ ...o }));
    offers.push({ termMonths: months, discountPercent: d, ...(badge ? { badge } : {}) });
    offers.sort((x, y) => x.termMonths - y.termMonths);
    await PricingSettings.updateOne({ key: 'global' }, { $set: { termOffers: offers } });
    invalidatePricingSettings();
    invalidateAddOnPricing();
    const pricingVersion = await bumpPricingVersion(actor(req), `new ${months}-month billing term (${d}% off)`);
    await audit({ actor: actor(req), action: 'pricing.term_added', targetType: 'PricingSettings', targetId: 'global', after: { termMonths: months, discountPercent: d } });
    res.status(201).json({ termOffers: offers, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/term-add'); }
}

/** DELETE /api/superadmin/billing/pricing-settings/terms/:months — remove a duration the SuperAdmin created (never monthly or the built-in 1, 2, 3 years). */
export async function saRemoveTerm(req: Request, res: Response): Promise<void> {
  try {
    const months = Number(req.params.months);
    if (BUILT_IN_TERMS.includes(months)) { res.status(422).json({ code: 'TERM_BUILT_IN', message: 'Monthly, 1, 2 and 3 years can’t be removed. Untick them on a module or add-on to stop selling them there.' }); return; }
    const s = await getPricingSettings(true);
    if (!definedTerms(s).includes(months)) { res.status(404).json({ message: 'That duration doesn’t exist' }); return; }
    const inUse = await Subscription.countDocuments({ termMonths: months, status: { $in: ['active', 'trialing', 'past_due'] } });
    if (inUse > 0) { res.status(409).json({ code: 'TERM_IN_USE', message: `${inUse} active plan${inUse === 1 ? ' is' : 's are'} on this duration. They keep it, so it can’t be removed. Untick it on the modules to stop selling it.`, inUse }); return; }
    const offers = allTermOffers(s).filter((o) => o.termMonths !== months);
    await PricingSettings.updateOne({ key: 'global' }, { $set: { termOffers: offers } });
    // It no longer exists, so it also leaves every module's and add-on's list.
    await Promise.all([
      BillingModule.updateMany({ allowedTerms: months }, { $pull: { allowedTerms: months } }),
      AddOnPricing.updateMany({ allowedTerms: months }, { $pull: { allowedTerms: months } }),
    ]);
    invalidatePricingSettings();
    invalidateAddOnPricing();
    invalidateModuleCache();
    const pricingVersion = await bumpPricingVersion(actor(req), `removed the ${months}-month billing term`);
    await audit({ actor: actor(req), action: 'pricing.term_removed', targetType: 'PricingSettings', targetId: 'global', before: { termMonths: months } });
    res.json({ termOffers: offers, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/term-remove'); }
}

// ─── calculator page: the opening seat count and ready-made plans on /pricing-calculator ───

export async function saGetCalculatorPage(_req: Request, res: Response): Promise<void> {
  try {
    const s = await getPricingSettings(true);
    const saved = s.calculatorPage?.bundles ? (typeof (s.calculatorPage as any).toObject === 'function' ? (s.calculatorPage as any).toObject() : s.calculatorPage) : null;
    res.json({
      page: saved ? {
        defaultSeats: saved.defaultSeats,
        defaultModules: saved.defaultModules ?? DEFAULT_CALCULATOR_PAGE.defaultModules,
        badges: badgesOf(saved),
        bundles: saved.bundles.map((raw: any) => { const b = typeof raw.toObject === 'function' ? raw.toObject() : raw; return ({ id: b.id, name: b.name, description: b.description || '', seats: b.seats, modules: [...(b.modules || [])], badge: badgeOf(b) }); }),
      } : DEFAULT_CALCULATOR_PAGE,
      isDefault: !saved,
      limits: { minSeats: s.minSeats, maxSeats: s.maxSeats, maxBundles: MAX_BUNDLES, maxBadges: MAX_BADGES },
    });
  } catch (err) { sendBillingError(res, err, 'sa/calculator-page'); }
}

export async function saUpdateCalculatorPage(req: Request, res: Response): Promise<void> {
  try {
    const s = await getPricingSettings(true);
    const r = sanitiseCalculatorPage(req.body, { minSeats: s.minSeats, maxSeats: s.maxSeats });
    if (!r.ok) { res.status(400).json({ message: r.message, field: r.field }); return; }
    await PricingSettings.updateOne({ key: 'global' }, { $set: { calculatorPage: r.page } });
    invalidatePricingSettings();
    // Presentation only — no price changes, so the pricing version is left alone.
    await audit({ actor: actor(req), action: 'pricing.calculator_page_updated', targetType: 'PricingSettings', targetId: 'global', before: s.calculatorPage ? { bundles: s.calculatorPage.bundles.length } : undefined, after: { defaultSeats: r.page.defaultSeats, defaultModules: r.page.defaultModules, badges: r.page.badges, bundles: r.page.bundles.map((b) => b.id) } });
    res.json({ page: r.page });
  } catch (err) { sendBillingError(res, err, 'sa/calculator-page-update'); }
}

/** Set the per-seat MONTHLY price (SuperAdmin only, versioned per currency like tier and module prices). */
export async function saSetSeatPrice(req: Request, res: Response): Promise<void> {
  try {
    const input = priceInput(req, res);
    if (!input) return;
    const s = await getPricingSettings(true);
    const same = s.seatPrices.filter((p) => p.currency === input.currency);
    const version = same.reduce((m, p) => Math.max(m, p.version), 0) + 1;
    const before = same.find((p) => p.isActive);
    same.forEach((p) => { p.isActive = false; });
    s.seatPrices.push({ priceId: `seat_${input.currency}_v${version}`, currency: input.currency, amountMinor: input.monthlyMinor, version, isActive: true, createdAt: new Date() } as any);
    s.markModified('seatPrices');
    await s.save();
    invalidatePricingSettings();
    const pricingVersion = await bumpPricingVersion(actor(req), `seat price ${input.currency} → ${money(input.monthlyMinor, input.currency)}/seat/month`);
    await audit({ actor: actor(req), action: 'pricing.seat_price_set', targetType: 'PricingSettings', targetId: 'seat', before: before ? { amountMinor: before.amountMinor, version: before.version } : undefined, after: { currency: input.currency, monthlyMinor: input.monthlyMinor, version, pricingVersion } });
    res.status(201).json({ seatPrices: s.seatPrices, pricingVersion });
  } catch (err) { sendBillingError(res, err, 'sa/seat-price'); }
}

export async function saPricingVersions(_req: Request, res: Response): Promise<void> {
  try {
    const s = await getPricingSettings(true);
    res.json({ current: s.pricingVersion, history: [...(s.versionHistory || [])].reverse() });
  } catch (err) { sendBillingError(res, err, 'sa/pricing-versions'); }
}

// ─── sales requests & calculator analytics ─────────────────────────────────

export async function saListSalesRequests(req: Request, res: Response): Promise<void> {
  try {
    const q: Record<string, unknown> = {};
    if (req.query.status && (SALES_REQUEST_STATUSES as readonly string[]).includes(String(req.query.status))) q.status = String(req.query.status);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const [rows, total] = await Promise.all([
      SalesRequest.find(q).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      SalesRequest.countDocuments(q),
    ]);
    res.json({ salesRequests: rows, total, page, limit });
  } catch (err) { sendBillingError(res, err, 'sa/sales-requests'); }
}

export async function saUpdateSalesRequest(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const row = await SalesRequest.findById(req.params.id);
    if (!row) { res.status(404).json({ message: 'Sales request not found' }); return; }
    const b = req.body || {};
    if (b.status !== undefined) {
      if (!(SALES_REQUEST_STATUSES as readonly string[]).includes(b.status)) { res.status(400).json({ message: `status must be one of ${SALES_REQUEST_STATUSES.join(', ')}` }); return; }
      row.status = b.status;
    }
    if (b.notes !== undefined) row.notes = String(b.notes).slice(0, 5000);
    row.handledBy = actor(req);
    await row.save();
    res.json({ salesRequest: row });
  } catch (err) { sendBillingError(res, err, 'sa/sales-request-update'); }
}

/** Calculator funnel: events by type and saved configurations by status, for a date range (default 30 days). */
export async function saPricingAnalytics(req: Request, res: Response): Promise<void> {
  try {
    const to = req.query.to ? new Date(String(req.query.to)) : new Date();
    const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 30 * 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) { res.status(400).json({ message: 'from / to must be dates' }); return; }
    const range = { createdAt: { $gte: from, $lte: to } };
    const [events, configurations, sales, converted] = await Promise.all([
      PricingEvent.aggregate([{ $match: range }, { $group: { _id: '$type', count: { $sum: 1 } } }]),
      PricingConfiguration.aggregate([{ $match: range }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
      SalesRequest.countDocuments(range),
      Subscription.countDocuments({ ...range, 'priceSnapshot.configurationId': { $exists: true }, $or: [{ paidCount: { $gt: 0 } }, { trialStart: { $exists: true } }] }),
    ]);
    res.json({
      from, to,
      events: Object.fromEntries(events.map((e) => [e._id, e.count])),
      configurations: Object.fromEntries(configurations.map((c) => [c._id, c.count])),
      salesRequests: sales,
      subscriptionsFromCalculator: converted,
    });
  } catch (err) { sendBillingError(res, err, 'sa/pricing-analytics'); }
}

// ─── coupons: see controllers/superadminCoupons.ts ─────────────────────────

// ─── gateways ──────────────────────────────────────────────────────────────

export async function saListGateways(_req: Request, res: Response): Promise<void> {
  try {
    const configs = await PaymentGatewayConfig.find({}).lean();
    const health = gatewayHealthSnapshot();
    res.json({
      mode: paymentsMode(),
      // Demo payments: no gateway is called, checkout opens a dummy success / failure window (config/payments.ts).
      demoPayments: demoPaymentsEnabled(),
      appHost: appHost(),
      gateways: CHECKOUT_GATEWAYS.map((code) => {
        const c = configs.find((x) => x.gateway === code);
        const adapter = getAdapter(code);
        return {
          code,
          enabled: c ? c.enabled : true,
          isDefault: !!c?.isDefault,
          displayName: c?.displayName,
          // Real keys present? (In demo mode the adapter itself always says yes.)
          hasKeys: realAdapter(code).isConfigured(resolveContext(code)),
          configured: gatewayConfigured(code),
          currencies: adapter.capabilities.currencies,
          capabilities: adapter.capabilities,
          health: health[code],
        };
      }),
    });
  } catch (err) { sendBillingError(res, err, 'sa/gateways'); }
}

export async function saUpdateGateway(req: Request, res: Response): Promise<void> {
  try {
    const code = String(req.params.gateway);
    if (!isGatewayCode(code) || code === 'manual') { res.status(404).json({ message: 'Unknown gateway' }); return; }
    const update: Record<string, unknown> = { updatedBy: actor(req) };
    if (req.body?.enabled !== undefined) update.enabled = !!req.body.enabled;
    if (req.body?.displayName !== undefined) update.displayName = String(req.body.displayName);
    if (req.body?.isDefault === true) {
      await PaymentGatewayConfig.updateMany({ gateway: { $ne: code } }, { $set: { isDefault: false } });
      update.isDefault = true;
    } else if (req.body?.isDefault === false) {
      update.isDefault = false;
    }
    const cfg = await PaymentGatewayConfig.findOneAndUpdate({ gateway: code }, { $set: update }, { upsert: true, returnDocument: 'after' });
    if (req.body?.resetHealth) resetGatewayHealth(code);
    await audit({ actor: actor(req), action: 'gateway.updated', targetType: 'PaymentGatewayConfig', targetId: code, after: cfg.toObject() });
    res.json({ gateway: cfg });
  } catch (err) { sendBillingError(res, err, 'sa/gateway-update'); }
}

// ─── seller profile ────────────────────────────────────────────────────────

const SELLER_FIELDS = ['legalName', 'tradeName', 'gstin', 'pan', 'cin', 'address', 'city', 'state', 'stateCode', 'postalCode', 'country',
  'sacCode', 'lutArn', 'lutFy', 'invoicePrefix', 'creditNotePrefix', 'signatoryName', 'supportEmail', 'supportPhone', 'eInvoicingRequired'] as const;

export async function saGetSellerProfile(_req: Request, res: Response): Promise<void> {
  try {
    const p = await getSellerProfile();
    res.json({ profile: p, missing: missingSellerFields(p), missingForExports: missingSellerFields(p, 'export') });
  } catch (err) { sendBillingError(res, err, 'sa/seller'); }
}

export async function saUpdateSellerProfile(req: Request, res: Response): Promise<void> {
  try {
    const p = await getSellerProfile();
    const before = p.toObject();
    for (const k of SELLER_FIELDS) {
      if (req.body?.[k] === undefined) continue;
      (p as any)[k] = k === 'eInvoicingRequired' ? !!req.body[k] : String(req.body[k]).trim();
    }
    // Whatever is filled in must be right (empty is fine — invoices just stay on hold). A wrong state code would
    // silently turn every sale into IGST, so it is refused here with the field to fix, and nothing is saved.
    const checked = checkSellerProfile(p.toObject() as any);
    if (checked.problem) { res.status(400).json({ message: checked.problem.message, field: checked.problem.field }); return; }
    for (const k of SELLER_FIELDS) { if (k !== 'eInvoicingRequired' && (checked.values as any)[k] !== undefined) (p as any)[k] = (checked.values as any)[k]; }
    p.updatedBy = actor(req);
    await p.save();
    await audit({ actor: actor(req), action: 'seller_profile.updated', targetType: 'PlatformBillingProfile', targetId: 'default', before, after: p.toObject() });
    res.json({ profile: p, missing: missingSellerFields(p), missingForExports: missingSellerFields(p, 'export') });
  } catch (err) { sendBillingError(res, err, 'sa/seller-update'); }
}

// ─── subscriptions ─────────────────────────────────────────────────────────

export async function saListSubscriptions(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
    if (req.query.planCode) filter.planCode = String(req.query.planCode);
    if (req.query.gateway) filter.gateway = String(req.query.gateway);
    if (req.query.workspaceId && oid(req.query.workspaceId)) filter.workspaceId = req.query.workspaceId;
    const [items, total] = await Promise.all([
      Subscription.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit)
        .select('-history').populate('workspaceId', 'name email company.name').lean(),
      Subscription.countDocuments(filter),
    ]);
    res.json({ items, total, page, limit });
  } catch (err) { sendBillingError(res, err, 'sa/subscriptions'); }
}

export async function saGetWorkspaceBilling(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String(req.params.workspaceId);
    if (!oid(workspaceId)) { res.status(400).json({ message: 'Invalid workspaceId' }); return; }
    const owner = await User.findById(workspaceId).select('name email company billing billingDetails billingCurrency business').lean();
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }
    const [subscriptions, payments, invoices, auditLog] = await Promise.all([
      Subscription.find({ workspaceId }).sort({ createdAt: -1 }).limit(20).lean(),
      BillingPayment.find({ workspaceId }).sort({ paidAt: -1 }).limit(100).lean(),
      BillingInvoice.find({ workspaceId }).sort({ issueDate: -1 }).limit(100).select('-seller -buyer').lean(),
      BillingAuditLog.find({ workspaceId }).sort({ createdAt: -1 }).limit(50).lean(),
    ]);
    res.json({ workspace: owner, subscriptions, payments, invoices, auditLog });
  } catch (err) { sendBillingError(res, err, 'sa/workspace'); }
}

export async function saOverride(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String(req.params.workspaceId);
    if (!oid(workspaceId)) { res.status(400).json({ message: 'Invalid workspaceId' }); return; }
    const action = String(req.body?.action || '') as OverrideAction;
    const sub = await superadminOverride(workspaceId, actor(req), { ...req.body, action });
    res.json({ subscription: sub });
  } catch (err) { sendBillingError(res, err, 'sa/override'); }
}

export async function saRecordManualPayment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String(req.params.workspaceId);
    if (!oid(workspaceId)) { res.status(400).json({ message: 'Invalid workspaceId' }); return; }
    res.status(201).json({ payment: await recordManualPayment(workspaceId, actor(req), req.body || {}) });
  } catch (err) { sendBillingError(res, err, 'sa/manual-payment'); }
}

export async function saSetBillingCurrency(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String(req.params.workspaceId);
    const currency = String(req.body?.currency || '');
    if (!oid(workspaceId) || !(BILLING_CURRENCIES as readonly string[]).includes(currency)) { res.status(400).json({ message: 'Valid workspaceId and currency (INR|USD) required' }); return; }
    const live = await Subscription.exists({ workspaceId, status: { $in: ['incomplete', 'trialing', 'active', 'past_due'] } });
    if (live) { res.status(409).json({ message: 'End the live subscription before changing billing currency' }); return; }
    const before = await User.findById(workspaceId).select('billingCurrency').lean();
    await User.updateOne({ _id: workspaceId }, { $set: { billingCurrency: currency } });
    await audit({ workspaceId, actor: actor(req), action: 'workspace.billing_currency', before, after: { billingCurrency: currency } });
    res.json({ ok: true, billingCurrency: currency });
  } catch (err) { sendBillingError(res, err, 'sa/currency'); }
}

// ─── payments & invoices ───────────────────────────────────────────────────

export async function saListPayments(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const filter: Record<string, unknown> = {};
    if (req.query.workspaceId && oid(req.query.workspaceId)) filter.workspaceId = req.query.workspaceId;
    if (req.query.gateway) filter.gateway = String(req.query.gateway);
    if (req.query.uninvoiced === 'true') filter.billingInvoiceId = { $exists: false };
    if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
    if (req.query.needsReview === 'true') filter.needsReview = true;
    const [items, total] = await Promise.all([
      BillingPayment.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('workspaceId', 'name email company.name').lean(),
      BillingPayment.countDocuments(filter),
    ]);
    res.json({ items, total, page, limit });
  } catch (err) { sendBillingError(res, err, 'sa/payments'); }
}

export async function saRefund(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const reason = String(req.body?.reason || '').trim();
    if (!reason) { res.status(400).json({ message: 'reason is required' }); return; }
    const payment = await BillingPayment.findById(req.params.id);
    if (!payment) { res.status(404).json({ message: 'Payment not found' }); return; }
    const amountMinor = req.body?.amountMinor === undefined ? payment.amountMinor - (payment.refundedMinor || 0) : Math.round(Number(req.body.amountMinor));
    const refund = await refundPayment(payment._id, amountMinor, reason, actor(req));
    await endAccessAfterRefund(req, payment, reason);
    res.json({ refund });
  } catch (err) { sendBillingError(res, err, 'sa/refund'); }
}

/** Access after a refund is the superadmin's call: body.endAccess = 'no' (default) | 'now' | 'period_end'. */
async function endAccessAfterRefund(req: Request, payment: { workspaceId: any; subscriptionId?: any }, reason: string): Promise<void> {
  const endAccess = String(req.body?.endAccess || 'no');
  if (endAccess === 'no' || !payment.subscriptionId) return;
  if (endAccess === 'now') { await superadminOverride(payment.workspaceId, actor(req), { action: 'end_now', note: `refund: ${reason}` }); return; }
  const sub = await Subscription.findById(payment.subscriptionId);
  if (!sub || !['trialing', 'active'].includes(sub.status)) return;
  if (sub.gateway === 'manual' || sub.billingType === 'prepaid') {
    // Prepaid / manual: end at the paid-through date (prepaid never renews anyway).
    sub.cancelAtPeriodEnd = true;
    sub.cancelReason = `refund: ${reason}`;
    await sub.save();
    await refreshBillingCache(payment.workspaceId);
  } else {
    // Same path as an owner cancel: no further charges are raised.
    await cancelSubscription(payment.workspaceId, actor(req), `refund: ${reason}`);
  }
}

export async function saIssuePendingInvoices(_req: Request, res: Response): Promise<void> {
  try { res.json(await issuePendingInvoices()); }
  catch (err) { sendBillingError(res, err, 'sa/issue-pending'); }
}

export async function saInvoicePdf(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const inv = await BillingInvoice.findById(req.params.id);
    if (!inv) { res.status(404).json({ message: 'Invoice not found' }); return; }
    const url = await invoiceDownloadUrl(inv);
    if (url) { res.redirect(302, url); return; }
    streamBillingInvoicePdf(res, inv);
  } catch (err) { sendBillingError(res, err, 'sa/invoice-pdf'); }
}

// ─── webhooks ──────────────────────────────────────────────────────────────

export async function saListWebhookEvents(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const filter: Record<string, unknown> = {};
    if (req.query.gateway) filter.gateway = String(req.query.gateway);
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.event) filter.event = String(req.query.event);
    const [items, total] = await Promise.all([
      PaymentWebhookEvent.find(filter).sort({ receivedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PaymentWebhookEvent.countDocuments(filter),
    ]);
    res.json({ items, total, page, limit });
  } catch (err) { sendBillingError(res, err, 'sa/webhooks'); }
}

/** Put a stored (normalised) event back in the queue. Handlers re-fetch provider state where it matters. */
export async function saReplayWebhookEvent(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const row = await requeueWebhookEvent(String(req.params.id));
    if (!row) { res.status(409).json({ message: 'Event not found, or it is being processed right now' }); return; }
    await audit({ actor: actor(req), action: 'webhook.replayed', targetType: 'PaymentWebhookEvent', targetId: String(row._id) });
    res.json({ ok: true, status: row.status });
  } catch (err) { sendBillingError(res, err, 'sa/replay'); }
}

// ─── payments held for review ──────────────────────────────────────────────

export async function saApproveReview(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    res.json(await approveReviewedPayment(String(req.params.id), actor(req)));
  } catch (err) { sendBillingError(res, err, 'sa/approve-review'); }
}

// ─── refund requests ───────────────────────────────────────────────────────

export async function saListRefundRequests(req: Request, res: Response): Promise<void> {
  try {
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
    if (req.query.workspaceId && oid(req.query.workspaceId)) filter.workspaceId = req.query.workspaceId;
    const items = await RefundRequest.find(filter).sort({ createdAt: -1 }).limit(200)
      .populate('workspaceId', 'name email company.name')
      .populate('paymentId', 'gateway gatewayPaymentId amountMinor refundedMinor currency paidAt purpose status').lean();
    res.json({ items });
  } catch (err) { sendBillingError(res, err, 'sa/refund-requests'); }
}

/** Approve: runs the normal refund path. Optional endAccess: no (default) | now | period_end. */
export async function saApproveRefundRequest(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const rr = await RefundRequest.findOneAndUpdate(
      { _id: req.params.id, status: 'open' },
      { $set: { status: 'approved', decidedBy: actor(req), decidedAt: new Date(), superadminNote: req.body?.note ? String(req.body.note).slice(0, 1000) : undefined } },
      { returnDocument: 'after' }
    );
    if (!rr) { res.status(409).json({ message: 'Request not found or already decided' }); return; }
    const payment = await BillingPayment.findById(rr.paymentId);
    if (!payment) { res.status(404).json({ message: 'Payment not found' }); return; }
    const amountMinor = req.body?.amountMinor !== undefined ? Math.round(Number(req.body.amountMinor)) : (rr.amountMinor ?? payment.amountMinor - (payment.refundedMinor || 0));
    let refund;
    try {
      refund = await refundPayment(payment._id, amountMinor, `Refund request: ${rr.reason}`.slice(0, 250), actor(req));
    } catch (err) {
      await RefundRequest.updateOne({ _id: rr._id }, { $set: { status: 'failed', superadminNote: `${rr.superadminNote || ''} — ${(err as Error).message}`.slice(0, 1000) } });
      throw err;
    }
    await RefundRequest.updateOne({ _id: rr._id }, { $set: { refundId: refund.refundId, refundedMinor: refund.amountMinor, ...(refund.status === 'succeeded' ? { status: 'refunded' } : refund.status === 'failed' ? { status: 'failed' } : {}) } });
    await endAccessAfterRefund(req, payment, `refund request ${rr._id}`);
    await audit({ workspaceId: rr.workspaceId, actor: actor(req), action: 'refund_request.approved', targetType: 'RefundRequest', targetId: String(rr._id), after: { amountMinor, refund } });
    await notifyOwner(rr.workspaceId, 'refund-request-decided', 'Refund approved', `Your refund request was approved: ${money(amountMinor, rr.currency)} is on its way back to you.`);
    res.json({ request: await RefundRequest.findById(rr._id).lean(), refund });
  } catch (err) { sendBillingError(res, err, 'sa/refund-approve'); }
}

export async function saRejectRefundRequest(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const note = String(req.body?.note || '').trim();
    if (!note) { res.status(400).json({ message: 'note (the reason, shown to the customer) is required' }); return; }
    const rr = await RefundRequest.findOneAndUpdate(
      { _id: req.params.id, status: 'open' },
      { $set: { status: 'rejected', decidedBy: actor(req), decidedAt: new Date(), superadminNote: note.slice(0, 1000) } },
      { returnDocument: 'after' }
    );
    if (!rr) { res.status(409).json({ message: 'Request not found or already decided' }); return; }
    await audit({ workspaceId: rr.workspaceId, actor: actor(req), action: 'refund_request.rejected', targetType: 'RefundRequest', targetId: String(rr._id), note });
    await notifyOwner(rr.workspaceId, 'refund-request-decided', 'Refund request declined', `Your refund request was declined: ${note}`);
    res.json({ request: rr });
  } catch (err) { sendBillingError(res, err, 'sa/refund-reject'); }
}

// ─── repricing ─────────────────────────────────────────────────────────────

export async function saRepriceSubscription(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    res.json(await repriceSubscription(String(req.params.id), actor(req), { noticeDays: req.body?.noticeDays }));
  } catch (err) { sendBillingError(res, err, 'sa/reprice'); }
}

export async function saCancelReprice(req: Request, res: Response): Promise<void> {
  try {
    if (!oid(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    res.json(await cancelReprice(String(req.params.id), actor(req)));
  } catch (err) { sendBillingError(res, err, 'sa/reprice-cancel'); }
}

export async function saRepriceAll(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    res.json(await repriceAll(actor(req), { tierCode: b.tierCode ? String(b.tierCode) : undefined, moduleKey: b.moduleKey ? String(b.moduleKey) : undefined, noticeDays: b.noticeDays }));
  } catch (err) { sendBillingError(res, err, 'sa/reprice-all'); }
}

// ─── reports & audit ───────────────────────────────────────────────────────

export async function saReports(req: Request, res: Response): Promise<void> {
  try {
    const from = req.query.from ? new Date(String(req.query.from)) : new Date(Date.now() - 30 * 86_400_000);
    const to = req.query.to ? new Date(String(req.query.to)) : new Date();
    const [byStatus, live, revenue, trialsStarted, trialsConverted, churned] = await Promise.all([
      Subscription.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Subscription.find({ status: { $in: ['active', 'past_due'] } }).select('amountMinor interval currency billingType termMonths priceSnapshot').lean(),
      BillingPayment.aggregate([
        { $match: { paidAt: { $gte: from, $lte: to }, status: { $in: ['captured', 'refunded', 'partially_refunded', 'disputed'] } } },
        { $group: { _id: { gateway: '$gateway', currency: '$currency' }, grossMinor: { $sum: '$amountMinor' }, taxableMinor: { $sum: '$taxableMinor' }, refundedMinor: { $sum: '$refundedMinor' }, count: { $sum: 1 } } },
      ]),
      Subscription.countDocuments({ trialStart: { $gte: from, $lte: to } }),
      Subscription.countDocuments({ trialStart: { $gte: from, $lte: to }, paidCount: { $gt: 0 } }),
      Subscription.countDocuments({ status: { $in: ['cancelled', 'expired'] }, endedAt: { $gte: from, $lte: to }, paidCount: { $gt: 0 } }),
    ]);
    // MRR per currency, GST-exclusive; annual plans count 1/12.
    const mrr: Record<string, number> = {};
    for (const s of live as any[]) {
      const monthly = s.billingType === 'prepaid' ? s.amountMinor / (s.termMonths || 12) : s.interval === 'year' ? s.amountMinor / 12 : s.amountMinor;
      mrr[s.currency] = (mrr[s.currency] || 0) + Math.round(monthly);
    }
    res.json({
      from, to,
      subscriptionsByStatus: Object.fromEntries(byStatus.map((x) => [x._id, x.count])),
      mrrMinorByCurrency: mrr,
      revenue: revenue.map((r) => ({ gateway: r._id.gateway, currency: r._id.currency, grossMinor: r.grossMinor, taxableMinor: r.taxableMinor, refundedMinor: r.refundedMinor, count: r.count })),
      trials: { started: trialsStarted, converted: trialsConverted },
      churnedPaid: churned,
      plans: [...(await getPlans()).keys()],
    });
  } catch (err) { sendBillingError(res, err, 'sa/reports'); }
}

export async function saAuditLog(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const filter: Record<string, unknown> = {};
    if (req.query.workspaceId && oid(req.query.workspaceId)) filter.workspaceId = req.query.workspaceId;
    if (req.query.action) filter.action = String(req.query.action);
    const [items, total] = await Promise.all([
      BillingAuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      BillingAuditLog.countDocuments(filter),
    ]);
    res.json({ items, total, page, limit });
  } catch (err) { sendBillingError(res, err, 'sa/audit'); }
}

export { GATEWAY_CODES };


// ─── per-workspace purchases (the admin Billing dashboard) ────────────────

const wsId = (req: Request): string | null => (oid(String(req.params.workspaceId)) ? String(req.params.workspaceId) : null);

// GET /api/superadmin/billing/workspaces/:workspaceId/dashboard
export async function saWorkspaceDashboard(req: Request, res: Response): Promise<void> {
  try {
    const id = wsId(req); if (!id) { res.status(400).json({ message: 'Invalid workspaceId' }); return; }
    res.json(await adminWorkspaceDashboard(id));
  } catch (err) { sendBillingError(res, err, 'sa/workspace-dashboard'); }
}

// POST /api/superadmin/billing/workspaces/:workspaceId/purchases/:id/(cancel|reactivate|end)
export async function saPurchaseAction(req: Request, res: Response): Promise<void> {
  try {
    const id = wsId(req); if (!id) { res.status(400).json({ message: 'Invalid workspaceId' }); return; }
    const kind = String(req.params.kind);
    const reason = String(req.body?.reason || '').trim();
    if (kind === 'cancel') res.json(await adminCancelExtra(id, actor(req), String(req.params.id), reason));
    else if (kind === 'reactivate') res.json(await adminReactivateExtra(id, actor(req), String(req.params.id)));
    else if (kind === 'end') res.json(await adminEndExtra(id, actor(req), String(req.params.id), reason));
    else res.status(404).json({ message: 'Unknown action' });
  } catch (err) { sendBillingError(res, err, 'sa/purchase-action'); }
}

// POST /api/superadmin/billing/workspaces/:workspaceId/extras/grant { seats, modules, termMonths, note }
export async function saGrantExtra(req: Request, res: Response): Promise<void> {
  try {
    const id = wsId(req); if (!id) { res.status(400).json({ message: 'Invalid workspaceId' }); return; }
    res.status(201).json(await adminGrantExtra(id, actor(req), req.body || {}));
  } catch (err) { sendBillingError(res, err, 'sa/grant-extra'); }
}

// ─── free trial: the seats and modules every card-less trial gets ───────────

export async function saGetFreeTrial(_req: Request, res: Response): Promise<void> {
  try {
    const s = await getPricingSettings(true);
    const f = freeTrialOf(s);
    const base = (await getPlans()).get(BASE_TIER);
    const fallback = { emailCredits: base?.limits?.emailCredits ?? 0, aiCredits: base?.limits?.aiCredits ?? 0, whatsappCredits: base?.limits?.whatsappCredits ?? 0, storageBytes: base?.limits?.storageBytes ?? 0 };
    res.json({ freeTrial: { seats: f.seats, modules: f.modules || null, credits: f.credits || null }, defaults: { credits: fallback }, limits: { minSeats: 2, maxSeats: s.maxSeats } });
  } catch (err) { sendBillingError(res, err, 'sa/free-trial'); }
}

/** PUT { seats: total seats, the owner included (≥ 2), modules: [keys] | null (null / empty = every module on sale) } */
export async function saUpdateFreeTrial(req: Request, res: Response): Promise<void> {
  try {
    const s = await getPricingSettings(true);
    const b = req.body || {};
    const seats = Number(b.seats);
    if (!Number.isInteger(seats) || seats < 2 || seats > s.maxSeats) { res.status(400).json({ message: `Seats must be a whole number from 2 to ${s.maxSeats} (the owner is included)`, field: 'seats' }); return; }
    let modules: string[] | undefined;
    if (b.modules !== undefined && b.modules !== null) {
      if (!Array.isArray(b.modules)) { res.status(400).json({ message: 'modules must be a list', field: 'modules' }); return; }
      modules = [...new Set(b.modules.map((m: unknown) => String(m).trim().toLowerCase()))] as string[];
      const bad = modules.find((m) => !isModuleKey(m));
      if (bad) { res.status(400).json({ message: `"${bad}" is not a module`, field: 'modules' }); return; }
      if (!modules.length) modules = undefined;
    }
    // credits: { emailCredits, aiCredits, whatsappCredits, storageBytes } | null (null = the same as the Base usage tier, Included credits tab)
    let credits: { emailCredits: number; aiCredits: number; whatsappCredits: number; storageBytes: number } | undefined;
    if (b.credits !== undefined && b.credits !== null) {
      const c = b.credits || {};
      const keys = ['emailCredits', 'aiCredits', 'whatsappCredits', 'storageBytes'] as const;
      for (const k of keys) {
        if (typeof c[k] !== 'number' || !Number.isFinite(c[k]) || c[k] < 0) { res.status(400).json({ message: 'Every credit amount must be a number, 0 or more', field: 'credits' }); return; }
      }
      credits = { emailCredits: Math.round(c.emailCredits), aiCredits: Math.round(c.aiCredits), whatsappCredits: Math.round(c.whatsappCredits), storageBytes: Math.round(c.storageBytes) };
    }
    const before = freeTrialOf(s);
    await PricingSettings.updateOne({ key: 'global' }, { $set: { freeTrial: { seats, ...(modules ? { modules } : {}), ...(credits ? { credits } : {}) } } });
    invalidatePricingSettings();
    await audit({ actor: actor(req), action: 'pricing.free_trial_updated', targetType: 'PricingSettings', targetId: 'global', before, after: { seats, modules: modules || null, credits: credits || null } });
    const updatedTrials = await syncRunningTrials(actor(req));
    res.json({ freeTrial: { seats, modules: modules || null, credits: credits || null }, updatedTrials });
  } catch (err) { sendBillingError(res, err, 'sa/free-trial-update'); }
}


// ─── Global modules (Admin → Global modules) ────────────────────────────────

type SwitchScope = { scope: 'global' | 'plan' | 'workspace'; target: string; label: string };

/** Which list a request is about: everyone's (default), one plan's or one workspace's. Null = no such plan or workspace. */
async function switchScope(input: any): Promise<SwitchScope | null> {
  const scope = String(input?.scope || 'global');
  const target = String(input?.target || '');
  if (scope === 'global') return { scope, target: '', label: 'Everyone' };
  if (scope === 'plan') {
    const plan: any = (await getPlans()).get(target);
    return plan ? { scope, target, label: `${plan.name} plan` } : null;
  }
  if (scope === 'workspace' && mongoose.isValidObjectId(target)) {
    const owner: any = await User.findById(target).select('name email').lean();
    return owner ? { scope, target, label: owner.name || owner.email } : null;
  }
  return null;
}

async function ownList(at: SwitchScope): Promise<string[]> {
  if (at.scope === 'global') return storedOff(true);
  const rule = await ModuleSwitchRule.findOne({ scope: at.scope, target: at.target }).lean();
  return rule?.off || [];
}

async function globalModuleRows(at: SwitchScope = { scope: 'global', target: '', label: 'Everyone' }) {
  const off = expandOff(await ownList(at));
  // What this plan or workspace cannot switch on itself, because it is off higher up.
  let locked: string[] = [];
  if (at.scope !== 'global') {
    const above = [...(await storedOff(true))];
    if (at.scope === 'workspace') {
      const { tier } = await getEntitlements(at.target);
      above.push(...((await ModuleSwitchRule.findOne({ scope: 'plan', target: tier }).lean())?.off || []));
    }
    locked = expandOff(above);
  }
  const row = (n: { key: string; name: string; blurb: string }) => ({ key: n.key, name: n.name, blurb: n.blurb, enabled: !off.includes(n.key) && !locked.includes(n.key), locked: locked.includes(n.key) });
  return {
    scope: at,
    plans: [...(await getPlans()).values()].map((p: any) => ({ code: p.code, name: p.name })),
    modules: GLOBAL_MODULES.map((m) => ({ ...row(m), parts: m.parts.map((p) => ({ ...row(p), pages: (p.pages || []).map(row) })) })),
    core: { name: 'Workspace', blurb: 'Team, Settings and Billing are always on.' },
  };
}

// GET /api/superadmin/billing/global-modules?scope=plan|workspace&target=…
export async function saGetGlobalModules(req: Request, res: Response): Promise<void> {
  try {
    const at = await switchScope(req.query);
    if (!at) { res.status(404).json({ message: 'No such plan or workspace' }); return; }
    res.json(await globalModuleRows(at));
  } catch (err) { console.error('[sa/global-modules/get]', err); res.status(500).json({ message: 'Server error' }); }
}

// PUT /api/superadmin/billing/global-modules  { keys: string[], enabled: boolean, scope?, target? } — switch modules, sections or single pages.
export async function saSetGlobalModules(req: Request, res: Response): Promise<void> {
  try {
    const keys: string[] = Array.isArray(req.body?.keys) ? [...new Set<string>(req.body.keys.map(String))] : [];
    if (typeof req.body?.enabled !== 'boolean') { res.status(400).json({ message: 'enabled must be true or false' }); return; }
    if (!keys.length) { res.status(400).json({ message: 'Pick at least one module' }); return; }
    const bad = keys.filter((k) => !GLOBAL_MODULE_KEYS.includes(k) && !GLOBAL_PART_KEYS.includes(k));
    if (bad.length) { res.status(400).json({ message: `Unknown module: ${bad.join(', ')}` }); return; }
    const enabled = req.body.enabled as boolean;
    const at = await switchScope(req.body);
    if (!at) { res.status(404).json({ message: 'No such plan or workspace' }); return; }

    const before = await ownList(at);
    const after = applySwitch(before, keys, enabled);
    const added = after.filter((k) => !before.includes(k));
    const removed = before.filter((k) => !after.includes(k));
    const actor = superadminActor((req as any).userId);

    if (at.scope === 'global') {
      // Two updates: MongoDB cannot add to and remove from one list at once.
      if (added.length) await PricingSettings.updateOne({ key: 'global' }, { $addToSet: { globalOff: { $each: added } } });
      if (removed.length || enabled) await PricingSettings.updateOne({ key: 'global' }, { $pullAll: { globalOff: [...new Set([...keys, ...removed])] } });
      const sold = (list: string[]) => list.filter((k) => (MODULE_KEYS as readonly string[]).includes(k));
      const switched = sold(enabled ? [...new Set([...keys, ...removed])] : added);
      if (switched.length) await BillingModule.updateMany({ key: { $in: switched as any[] } }, { $set: { platformEnabled: enabled } });
      invalidatePricingSettings();
    } else {
      await ModuleSwitchRule.updateOne({ scope: at.scope, target: at.target }, { $set: { off: after } }, { upsert: true });
    }
    invalidateModuleSwitch();
    invalidateSwitchRules();
    invalidateAllEntitlements();

    if (added.length || removed.length) {
      const names = keys.map(switchLabel);
      await audit({
        actor, action: 'modules.switched', targetType: 'ModuleSwitch',
        targetId: at.scope === 'global' ? 'global' : `${at.scope}:${at.target}`,
        ...(at.scope === 'workspace' ? { workspaceId: at.target } : {}),
        before: { off: before },
        after: { off: after, keys, names, enabled, scope: at.scope, label: at.label },
      });
      if (at.scope === 'global') await bumpPricingVersion(actor, `${keys.join(', ')} switched ${enabled ? 'on' : 'off'} for everyone`);
    }
    res.json(await globalModuleRows(at));
  } catch (err) { console.error('[sa/global-modules/set]', err); res.status(500).json({ message: 'Server error' }); }
}

// GET /api/superadmin/billing/global-modules/history?page=1
export async function saGlobalModuleHistory(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
    const limit = 25;
    const filter = { action: 'modules.switched' };
    const [rows, total] = await Promise.all([
      BillingAuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      BillingAuditLog.countDocuments(filter),
    ]);
    const ids = [...new Set(rows.map((r) => r.actor.split(':')[1]).filter((id) => mongoose.isValidObjectId(id)))];
    const people: any[] = ids.length
      ? (await Promise.all([User.find({ _id: { $in: ids } }).select('name email').lean(), AdminStaff.find({ _id: { $in: ids } }).select('name email').lean()])).flat()
      : [];
    const names = new Map(people.map((p) => [String(p._id), p.name || p.email]));
    res.json({
      page, total, pages: Math.max(1, Math.ceil(total / limit)),
      entries: rows.map((r) => ({
        id: String((r as any)._id), at: r.createdAt,
        by: names.get(r.actor.split(':')[1]) || 'Super admin',
        enabled: !!r.after?.enabled, changed: r.after?.names || [],
        scope: r.after?.scope || 'global', label: r.after?.label || 'Everyone',
      })),
    });
  } catch (err) { console.error('[sa/global-modules/history]', err); res.status(500).json({ message: 'Server error' }); }
}
