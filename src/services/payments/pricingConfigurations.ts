/**
 * Public pricing calculator + saved configurations (BILLING_V3_PRICING.md §6).
 *
 *   calculate()            price a configuration — no login, no workspace
 *   create/get/update()    a saved configuration, owned by whoever holds its
 *                          sessionToken until a workspace claims it
 *   claim()                bind it to a workspace (signup, or after login)
 *   startTrialFrom() /     start the monthly trial / checkout from it — the
 *   checkoutFrom()         normal billing services re-validate and re-price
 *                          everything; the configuration only supplies the choice
 *
 * The browser never sends a price; a configuration never stores one as truth.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import PricingConfiguration, { IPricingConfiguration } from '../../models/PricingConfiguration';
import SalesRequest from '../../models/SalesRequest';
import PricingEvent, { PRICING_EVENT_TYPES, PricingEventType } from '../../models/PricingEvent';
import { BillingCurrency, BillingType, DEFAULT_BILLING_CURRENCY, isBillingCurrency, isBillingType, isPrepaidTerm, BASE_TIER, BILLING_CURRENCIES } from '../../config/plans';
import { canonicalModuleKey } from '../../config/billingModules';
import { BillingError, loadOwner } from './billingSupport';
import { quotePurchase, termOptions, catalogueFor } from './catalogService';
import { gstApplies, MIN_CHARGE_MINOR } from './pricing';
import { getPricingSettings } from './pricingSettings';
import { sendBillingAlert } from './billingAlerts';
import { pageForVisitors } from './calculatorPage';

type Id = string | mongoose.Types.ObjectId;
const DAY = 86_400_000;

// ─── session tokens ────────────────────────────────────────────────────────

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function newSessionToken(): { token: string; hash: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

export function tokenMatches(hash: string, token: unknown): boolean {
  if (!token || typeof token !== 'string') return false;
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(hashToken(token), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ─── input ─────────────────────────────────────────────────────────────────

export interface CalcInput {
  currency: BillingCurrency;
  seats: unknown;
  modules: string[];
  tierCode: string;
  billingType: BillingType;
  termMonths: number;
  couponCode?: string;
  country?: string;
}

/** Normalise calculator input (defaults: INR, Base tier, monthly). Throws BillingError 400 on bad types. Pure. */
export function parseCalcInput(b: any, fallback?: Partial<CalcInput>): CalcInput {
  const body = b || {};
  const currency = String(body.currency ?? fallback?.currency ?? DEFAULT_BILLING_CURRENCY).toUpperCase();
  if (!isBillingCurrency(currency)) throw new BillingError(400, 'INVALID_CURRENCY', `currency must be one of ${BILLING_CURRENCIES.join(', ')}`);
  const billingType = String(body.billingType ?? fallback?.billingType ?? 'recurring');
  if (!isBillingType(billingType)) throw new BillingError(400, 'INVALID_BILLING_TYPE', 'billingType must be recurring or prepaid');
  let termMonths = 1;
  if (billingType === 'prepaid') {
    const t = Number(body.termMonths ?? fallback?.termMonths);
    if (!isPrepaidTerm(t)) throw new BillingError(400, 'INVALID_TERM', 'Choose one of the prepaid durations on offer');
    termMonths = t;
  }
  const rawModules = body.modules ?? fallback?.modules ?? [];
  if (!Array.isArray(rawModules)) throw new BillingError(400, 'INVALID_INPUT', 'modules must be an array of module keys');
  const tierCode = String(body.tierCode ?? fallback?.tierCode ?? BASE_TIER).trim().toLowerCase() || BASE_TIER;
  const coupon = body.couponCode !== undefined ? body.couponCode : fallback?.couponCode;
  return {
    currency,
    seats: body.seats ?? fallback?.seats,
    modules: rawModules.map((m: unknown) => String(m)),
    tierCode,
    billingType,
    termMonths,
    couponCode: coupon ? String(coupon).trim().slice(0, 40) || undefined : undefined,
    country: body.country ? String(body.country).slice(0, 60) : fallback?.country,
  };
}

// ─── calculate ─────────────────────────────────────────────────────────────

/**
 * Price a configuration for the calculator. An unusable coupon does not fail
 * the whole calculation — it comes back as `coupon.error` with the price
 * without it.
 */
export async function calculate(input: CalcInput, ctx: { workspaceId?: Id | null; gst?: boolean; ip?: string } = {}) {
  const gst = ctx.gst ?? gstApplies(input.currency, input.country);
  const req = {
    tierCode: input.tierCode, modules: input.modules, seats: input.seats, billingType: input.billingType,
    termMonths: input.termMonths, currency: input.currency, gst, purchase: false,
    couponGuardKey: ctx.ip ? `ip:${ctx.ip}` : undefined,
  };
  let couponError: { code: string; message: string } | null = null;
  let r;
  try {
    r = await quotePurchase(ctx.workspaceId ?? null, { ...req, couponCode: input.couponCode });
  } catch (err) {
    if (!(err instanceof BillingError) || !err.code.startsWith('COUPON_') || !input.couponCode) throw err;
    // Anonymous callers get one generic answer, so the public calculator can't be used to probe which codes exist.
    couponError = ctx.workspaceId ? { code: err.code, message: err.message } : { code: 'COUPON_NOT_APPLICABLE', message: 'This coupon can’t be applied to this plan' };
    r = await quotePurchase(ctx.workspaceId ?? null, { ...req, couponCode: null });
  }
  // Prepaid is one gateway order: a coupon that takes it under the minimum charge is refused at checkout,
  // so the calculator shows it as not applicable now instead of saving a configuration that can't be paid.
  if (input.billingType === 'prepaid' && r.quote.discountMinor > 0 && r.quote.totalMinor < MIN_CHARGE_MINOR) {
    couponError = { code: ctx.workspaceId ? 'AMOUNT_TOO_SMALL' : 'COUPON_NOT_APPLICABLE', message: 'This coupon takes the total below the minimum charge, so it can’t be used on a prepaid plan' };
    r = await quotePurchase(ctx.workspaceId ?? null, { ...req, couponCode: null });
  }
  const q = r.quote;
  return {
    currency: q.currency,
    pricingVersion: q.pricingVersion,
    gst,
    gstNote: gst ? 'Prices exclude 18% tax, shown separately.' : 'No tax — export of services (customers outside India).',
    seats: r.seats,
    modules: r.modules,
    tierCode: r.tierCode,
    billingType: input.billingType,
    termMonths: q.termMonths,
    quote: q,
    lines: r.lines,
    terms: await termOptions(r),
    coupon: input.couponCode ? { code: input.couponCode.toUpperCase(), applied: !couponError && q.discountMinor > 0, discountMinor: q.discountMinor, error: couponError } : null,
    trial: input.billingType === 'recurring' ? { days: r.plan.trialDays || 30, usageTier: BASE_TIER, note: 'The free trial includes your chosen seats and modules with Base-tier usage.' } : null,
  };
}

/** GET /api/v1/pricing/config — everything the calculator needs to render. */
export async function publicConfig(currency: BillingCurrency) {
  const [c, settings] = await Promise.all([catalogueFor(currency), getPricingSettings()]);
  const buyable = new Set(c.modules.filter((m) => m.purchasable).map((m) => m.key));
  const base = c.tiers.find((t) => t.isBase);
  return {
    ...c,
    /** Presets and opening seat count for /pricing-calculator (SuperAdmin → Pricing → Calculator page). */
    page: pageForVisitors(settings.calculatorPage, buyable, { minSeats: settings.minSeats, maxSeats: settings.maxSeats }),
    /** What every paid workspace gets for ₹0 (the Base tier's usage), for the "Included" panel. */
    included: base ? { usage: base.usage, trialDays: base.trialDays } : null,
    currencies: [...BILLING_CURRENCIES],
    defaultCurrency: DEFAULT_BILLING_CURRENCY,
    gstNote: currency === 'INR' ? 'Prices exclude 18% tax.' : 'Prices exclude taxes. No tax for customers outside India.',
    rules: {
      ownerCountsAsSeat: true,
      freeOwnerSeat: false,
      minModules: 1,
      baseTierIncluded: true,
      oneCouponAtATime: true,
      trial: 'Monthly plans start with a free trial (once per workspace): your chosen seats and modules, Base-tier usage.',
    },
  };
}

// ─── saved configurations ──────────────────────────────────────────────────

async function ttlDate(): Promise<Date> {
  const s = await getPricingSettings();
  return new Date(Date.now() + (s.configurationTtlDays || 7) * DAY);
}

function lastQuoteOf(calc: Awaited<ReturnType<typeof calculate>>) {
  const q = calc.quote;
  return { pricingVersion: q.pricingVersion, monthlyMinor: q.monthlyMinor, taxableMinor: q.taxableMinor, taxMinor: q.taxMinor, totalMinor: q.totalMinor, discountMinor: q.discountMinor, gst: q.gst };
}

function view(cfg: IPricingConfiguration) {
  return {
    configurationId: String(cfg._id),
    status: cfg.status,
    currency: cfg.currency,
    seats: cfg.seats,
    modules: cfg.modules,
    tierCode: cfg.tierCode,
    billingType: cfg.billingType,
    termMonths: cfg.termMonths,
    couponCode: cfg.couponCode || null,
    claimed: !!cfg.workspaceId,
    expiresAt: cfg.expiresAt || null,
    createdAt: cfg.createdAt,
    updatedAt: cfg.updatedAt,
  };
}

function sourceOf(b: any) {
  const s = b?.source || {};
  const pick = (v: unknown) => (v ? String(v).slice(0, 200) : undefined);
  return { utmSource: pick(s.utmSource), utmMedium: pick(s.utmMedium), utmCampaign: pick(s.utmCampaign), referrer: pick(s.referrer), landingPath: pick(s.landingPath) };
}

export async function createConfiguration(body: any, ip?: string) {
  const input = parseCalcInput(body);
  const calc = await calculate(input, { ip });
  const { token, hash } = newSessionToken();
  const cfg = await PricingConfiguration.create({
    sessionTokenHash: hash,
    status: 'draft',
    currency: calc.currency,
    seats: calc.seats,
    modules: calc.modules,
    tierCode: calc.tierCode,
    billingType: input.billingType,
    termMonths: calc.termMonths,
    couponCode: calc.coupon?.applied ? calc.coupon.code : undefined,
    lastQuote: lastQuoteOf(calc),
    source: sourceOf(body),
    expiresAt: await ttlDate(),
  });
  return { ...view(cfg), sessionToken: token, calculation: calc };
}

/** Load a configuration the caller may use: the session token matches, or it belongs to the caller's workspace. 404 otherwise. */
export async function loadConfiguration(id: unknown, access: { token?: unknown; workspaceId?: Id | null }): Promise<IPricingConfiguration> {
  if (!mongoose.Types.ObjectId.isValid(String(id))) throw new BillingError(404, 'CONFIGURATION_NOT_FOUND', 'Configuration not found or expired');
  const cfg = await PricingConfiguration.findById(String(id));
  if (!cfg || (cfg.expiresAt && cfg.expiresAt.getTime() < Date.now())) throw new BillingError(404, 'CONFIGURATION_NOT_FOUND', 'Configuration not found or expired');
  const ownWorkspace = !!access.workspaceId && !!cfg.workspaceId && String(cfg.workspaceId) === String(access.workspaceId);
  const tokenOk = tokenMatches(cfg.sessionTokenHash, access.token);
  // A configuration claimed by a workspace is only that workspace's (the token alone no longer opens it).
  if (cfg.workspaceId ? !ownWorkspace : !tokenOk) throw new BillingError(404, 'CONFIGURATION_NOT_FOUND', 'Configuration not found or expired');
  return cfg;
}

function inputOf(cfg: IPricingConfiguration): CalcInput {
  return {
    currency: cfg.currency, seats: cfg.seats, modules: cfg.modules, tierCode: cfg.tierCode,
    billingType: cfg.billingType, termMonths: cfg.termMonths, couponCode: cfg.couponCode,
  };
}

/** A configuration with a fresh price. `priceChanged` = prices moved since it was saved. */
export async function getConfiguration(id: unknown, access: { token?: unknown; workspaceId?: Id | null }, ip?: string) {
  const cfg = await loadConfiguration(id, access);
  let gst: boolean | undefined;
  if (cfg.workspaceId) {
    const owner = await loadOwner(cfg.workspaceId).catch(() => null);
    const country = (owner?.billingDetails as any)?.country || (owner?.business as any)?.country;
    if (country) gst = gstApplies(cfg.currency, country);
  }
  const calc = await calculate(inputOf(cfg), { workspaceId: cfg.workspaceId || null, gst, ip });
  const before = cfg.lastQuote?.pricingVersion;
  return { ...view(cfg), priceChanged: !!before && before !== calc.pricingVersion, calculation: calc };
}

export async function updateConfiguration(id: unknown, access: { token?: unknown; workspaceId?: Id | null }, body: any, ip?: string) {
  const cfg = await loadConfiguration(id, access);
  if (cfg.status === 'checkout_started') throw new BillingError(409, 'CONFIGURATION_LOCKED', 'A checkout was already started from this configuration — create a new one to change it');
  const input = parseCalcInput(body, inputOf(cfg));
  const calc = await calculate(input, { workspaceId: cfg.workspaceId || null, ip });
  cfg.set({
    currency: calc.currency, seats: calc.seats, modules: calc.modules, tierCode: calc.tierCode,
    billingType: input.billingType, termMonths: calc.termMonths,
    couponCode: calc.coupon?.applied ? calc.coupon.code : undefined,
    lastQuote: lastQuoteOf(calc), expiresAt: await ttlDate(),
  });
  await cfg.save();
  return { ...view(cfg), calculation: calc };
}

/** Bind a configuration to a workspace (signup or after login). Idempotent for the same workspace. */
export async function claimConfiguration(id: unknown, token: unknown, workspaceId: Id) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) throw new BillingError(404, 'CONFIGURATION_NOT_FOUND', 'Configuration not found or expired');
  const cfg = await PricingConfiguration.findById(String(id));
  if (!cfg || (cfg.expiresAt && cfg.expiresAt.getTime() < Date.now())) throw new BillingError(404, 'CONFIGURATION_NOT_FOUND', 'Configuration not found or expired');
  if (cfg.workspaceId) {
    if (String(cfg.workspaceId) === String(workspaceId)) return cfg;
    throw new BillingError(404, 'CONFIGURATION_NOT_FOUND', 'Configuration not found or expired');
  }
  if (!tokenMatches(cfg.sessionTokenHash, token)) throw new BillingError(404, 'CONFIGURATION_NOT_FOUND', 'Configuration not found or expired');
  const claimed = await PricingConfiguration.findOneAndUpdate(
    { _id: cfg._id, $or: [{ workspaceId: { $exists: false } }, { workspaceId: null }] },
    { $set: { workspaceId, status: 'claimed', claimedAt: new Date(), expiresAt: await ttlDate() } },
    { returnDocument: 'after' }
  );
  if (!claimed) {
    // Lost a race. If the winner is this same workspace (two requests from one page, e.g. React's dev
    // double-effect or a double click), the claim is already done: succeed instead of failing.
    const now = await PricingConfiguration.findById(cfg._id);
    if (now?.workspaceId && String(now.workspaceId) === String(workspaceId)) return now;
    throw new BillingError(409, 'CONFIGURATION_CLAIMED', 'This configuration was just claimed by another account');
  }
  return claimed;
}

// ─── checkout from a configuration ─────────────────────────────────────────

async function configurationFor(workspaceId: Id, id: unknown, token: unknown) {
  // Not claimed yet but the browser holds the token → claim it now.
  let cfg: IPricingConfiguration | null = null;
  if (token) {
    try { cfg = await claimConfiguration(id, token, workspaceId); } catch (err) { if (!(err instanceof BillingError) || err.status !== 404) throw err; }
  }
  if (!cfg) cfg = await loadConfiguration(id, { workspaceId });
  if (cfg.status === 'checkout_started' && cfg.checkoutStartedAt && Date.now() - cfg.checkoutStartedAt.getTime() < 60_000) {
    throw new BillingError(409, 'CHECKOUT_IN_PROGRESS', 'A checkout from this configuration was just started');
  }
  return cfg;
}

async function markCheckout(cfg: IPricingConfiguration, link: { subscriptionId?: string; intentId?: string; couponCode?: unknown }) {
  const coupon = couponFor(cfg, link.couponCode);
  await PricingConfiguration.updateOne({ _id: cfg._id }, {
    ...(coupon ? {} : { $unset: { couponCode: 1 } }),
    $set: {
      ...(coupon ? { couponCode: coupon } : {}),
      status: 'checkout_started', checkoutStartedAt: new Date(), expiresAt: null,
      ...(link.subscriptionId ? { subscriptionId: link.subscriptionId } : {}),
      ...(link.intentId ? { paymentIntentId: link.intentId } : {}),
    },
  });
}

/** Monthly + free trial from a configuration. Refuses (409) when the workspace can't have a trial, so nobody is charged by surprise. */
/** The coupon for a checkout from a configuration: body `couponCode` wins (null / '' = drop it), else the saved one. */
function couponFor(cfg: IPricingConfiguration, override: unknown): string | undefined {
  if (override === undefined) return cfg.couponCode || undefined;
  return override ? String(override).trim().slice(0, 40) || undefined : undefined;
}

export async function startTrialFrom(workspaceId: Id, actor: string, id: unknown, input: { gateway: string; mandateMethod?: string; sessionToken?: unknown; couponCode?: unknown }) {
  const cfg = await configurationFor(workspaceId, id, input.sessionToken);
  if (cfg.billingType !== 'recurring') throw new BillingError(422, 'TRIAL_MONTHLY_ONLY', 'The free trial is for monthly plans. Switch the configuration to monthly, or check out the prepaid plan.');
  const owner = await loadOwner(workspaceId);
  const { isTrialEligible } = await import('./catalogService');
  const { getPlans } = await import('../entitlementService');
  const plan = (await getPlans()).get(cfg.tierCode);
  if (!plan?.trialDays || !(await isTrialEligible(workspaceId, owner))) {
    throw new BillingError(409, 'TRIAL_NOT_AVAILABLE', 'A free trial isn’t available for this workspace — continue to checkout instead');
  }
  const { startMonthly } = await import('./recurringEngine');
  const out = await startMonthly(workspaceId, actor, {
    tierCode: cfg.tierCode, modules: cfg.modules, seats: cfg.seats, gateway: input.gateway, couponCode: couponFor(cfg, input.couponCode),
    mandateMethod: input.mandateMethod, currency: cfg.currency, configurationId: String(cfg._id),
  });
  await markCheckout(cfg, { subscriptionId: (out as any).subscriptionId, couponCode: input.couponCode });
  return { configurationId: String(cfg._id), ...out };
}

/**
 * Card-less free trial from a configuration (monthly plans only): starts right away with no payment method.
 * Called after sign-up + login with the plan the visitor built on /pricing.
 */
export async function startFreeTrialFrom(workspaceId: Id, actor: string, id: unknown, input: { sessionToken?: unknown }) {
  const cfg = await configurationFor(workspaceId, id, input.sessionToken);
  // The card-less free trial runs on the chosen seats and modules whatever term the visitor picked on the calculator (1 year, 2 years …):
  // nothing is charged during it, and the saved configuration keeps that term, so Billing offers it again when the person buys.
  const { startFreeTrial } = await import('./trialService');
  const out = await startFreeTrial(workspaceId, actor, { tierCode: cfg.tierCode, modules: cfg.modules, seats: cfg.seats, currency: cfg.currency, configurationId: String(cfg._id) });
  await markCheckout(cfg, { subscriptionId: out.subscriptionId });
  return { configurationId: String(cfg._id), ...out };
}

/** Checkout from a configuration: monthly (mandate, trial if eligible) or prepaid (order). */
export async function checkoutFrom(workspaceId: Id, actor: string, id: unknown, input: { gateway: string; mandateMethod?: string; sessionToken?: unknown; couponCode?: unknown }) {
  const cfg = await configurationFor(workspaceId, id, input.sessionToken);
  if (cfg.billingType === 'prepaid') {
    const { startPrepaidOrder } = await import('./prepaidService');
    const out = await startPrepaidOrder(workspaceId, actor, {
      tierCode: cfg.tierCode, modules: cfg.modules, seats: cfg.seats, termMonths: cfg.termMonths, gateway: input.gateway,
      couponCode: couponFor(cfg, input.couponCode), currency: cfg.currency, configurationId: String(cfg._id),
    });
    await markCheckout(cfg, { intentId: out.intentId, couponCode: input.couponCode });
    return { configurationId: String(cfg._id), ...out };
  }
  const { startMonthly } = await import('./recurringEngine');
  const out = await startMonthly(workspaceId, actor, {
    tierCode: cfg.tierCode, modules: cfg.modules, seats: cfg.seats, gateway: input.gateway, couponCode: couponFor(cfg, input.couponCode),
    mandateMethod: input.mandateMethod, currency: cfg.currency, configurationId: String(cfg._id),
  });
  await markCheckout(cfg, { subscriptionId: (out as any).subscriptionId, couponCode: input.couponCode });
  return { configurationId: String(cfg._id), ...out };
}

// ─── sales requests & events ───────────────────────────────────────────────

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function createSalesRequest(b: any, workspaceId?: Id | null) {
  const name = String(b?.name || '').trim();
  const email = String(b?.email || '').trim().toLowerCase();
  if (!name || name.length > 120) throw new BillingError(400, 'NAME_REQUIRED', 'Your name is required');
  if (!EMAIL_RE.test(email) || email.length > 200) throw new BillingError(400, 'INVALID_EMAIL', 'A valid email is required');
  const seats = b?.seats !== undefined && b?.seats !== null && b?.seats !== '' ? Number(b.seats) : undefined;
  if (seats !== undefined && !(Number.isInteger(seats) && seats >= 1 && seats <= 1_000_000)) throw new BillingError(400, 'INVALID_SEATS', 'seats must be a whole number');
  const modules = Array.isArray(b?.modules) ? [...new Set(b.modules.map(canonicalModuleKey).filter(Boolean) as string[])] : undefined;
  const configurationId = b?.configurationId && mongoose.Types.ObjectId.isValid(String(b.configurationId)) ? String(b.configurationId) : undefined;
  const currency = isBillingCurrency(String(b?.currency || '').toUpperCase()) ? String(b.currency).toUpperCase() : undefined;
  const row = await SalesRequest.create({
    name, email,
    phone: b?.phone ? String(b.phone).slice(0, 40) : undefined,
    company: b?.company ? String(b.company).slice(0, 200) : undefined,
    seats, modules, currency,
    message: b?.message ? String(b.message).slice(0, 2000) : undefined,
    configurationId,
    workspaceId: workspaceId || undefined,
  });
  void sendBillingAlert('New sales request', `${name} <${email}>${row.company ? ` (${row.company})` : ''} asked to talk to sales${seats ? ` — ${seats} seats` : ''}. Review it in SuperAdmin → Billing → Sales requests.`).catch(() => undefined);
  return { id: String(row._id), status: row.status };
}

/** Store one analytics event. Unknown types are a 400; `data` is flattened to ≤ 12 primitive fields. */
export async function recordPricingEvent(b: any) {
  const type = String(b?.type || '');
  if (!(PRICING_EVENT_TYPES as readonly string[]).includes(type)) throw new BillingError(400, 'INVALID_EVENT', `type must be one of: ${PRICING_EVENT_TYPES.join(', ')}`);
  const data: Record<string, string | number | boolean | null> = {};
  if (b?.data && typeof b.data === 'object' && !Array.isArray(b.data)) {
    for (const [k, v] of Object.entries(b.data).slice(0, 12)) {
      const key = String(k).slice(0, 40);
      if (v === null || typeof v === 'number' || typeof v === 'boolean') data[key] = v as any;
      else if (typeof v === 'string') data[key] = v.slice(0, 100);
    }
  }
  await PricingEvent.create({
    type: type as PricingEventType,
    sessionId: b?.sessionId ? String(b.sessionId).slice(0, 64) : undefined,
    configurationId: b?.configurationId && mongoose.Types.ObjectId.isValid(String(b.configurationId)) ? String(b.configurationId) : undefined,
    data: Object.keys(data).length ? data : undefined,
  });
}