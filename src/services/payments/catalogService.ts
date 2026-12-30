/**
 * The sellable catalogue (BILLING_V3_PRICING.md): seat price (PricingSettings),
 * module prices + availability (BillingModule), usage-tier prices + limits
 * (Plan), and server-side quotes built from them (pricing.ts). Every price is
 * SuperAdmin-only and versioned; the browser never sends one.
 */
import mongoose from 'mongoose';
import BillingModule, { IBillingModule, IModulePrice } from '../../models/BillingModule';
import { IPlan, IPlanPrice } from '../../models/Plan';
import Subscription from '../../models/Subscription';
import { termsOrAll } from '../../config/addOns';
import { MODULE_DEFS, ModuleKey, normaliseModules, moduleDef, ModuleAvailability, RETIRED_MODULE_KEYS } from '../../config/billingModules';
import { BillingCurrency, BillingType, PlanTier, isPrepaidTerm, isSellableTier, BASE_TIER, USAGE_LIMIT_KEYS } from '../../config/plans';
import { getPlans } from '../entitlementService';
import { buildQuote, Quote, QuoteLine, quoteLines, offerPrice, MIN_CHARGE_MINOR } from './pricing';
import { BillingError } from './billingSupport';
import { findUsableCoupon } from './couponService';
import { disabledModules } from './moduleSwitch';
import { getPricingSettings, activeSeatPrice, termOfferFor, allTermOffers, definedTerms } from './pricingSettings';
import type { IPricingSettings } from '../../models/PricingSettings';
import type { ICoupon } from '../../models/Coupon';

type Id = string | mongoose.Types.ObjectId;

// ─── module cache ──────────────────────────────────────────────────────────

let moduleCache: { at: number; byKey: Map<string, IBillingModule> } | null = null;
const TTL = 60_000;

export async function getModules(force = false): Promise<Map<string, IBillingModule>> {
  if (!force && moduleCache && Date.now() - moduleCache.at < TTL) return moduleCache.byKey;
  const rows = await BillingModule.find({}).sort({ sortOrder: 1 });
  moduleCache = { at: Date.now(), byKey: new Map(rows.map((m) => [m.key, m])) };
  return moduleCache.byKey;
}

export function invalidateModuleCache(): void {
  moduleCache = null;
}

/** Create module rows that don't exist yet (names only — the SuperAdmin sets prices). */
export async function seedModules(): Promise<void> {
  // Pricing v3: 'hr' became 'hrms' (renamed in place, prices kept) and 'ai' was retired.
  const coll = BillingModule.collection;
  const hr = await coll.findOne({ key: 'hr' });
  if (hr) {
    const keepHrPrices = async () => {
      // 'hrms' already exists (another instance seeded it): carry the old prices over if it has none, then drop 'hr'.
      const hrms = await coll.findOne({ key: 'hrms' });
      if (hrms && !(hrms.prices?.length) && hr.prices?.length) await coll.updateOne({ key: 'hrms' }, { $set: { prices: hr.prices } });
      await coll.deleteOne({ key: 'hr' });
    };
    try {
      if (await coll.findOne({ key: 'hrms' })) await keepHrPrices();
      else await coll.updateOne({ key: 'hr' }, { $set: { key: 'hrms', name: 'HRMS' } });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      await keepHrPrices();
    }
    console.log('[billing] module "hr" renamed to "hrms"');
  }
  const retired = await BillingModule.collection.deleteMany({ key: { $in: RETIRED_MODULE_KEYS } });
  if (retired.deletedCount) console.log(`[billing] removed retired module(s): ${RETIRED_MODULE_KEYS.join(', ')}`);
  for (const def of MODULE_DEFS) {
    if (await BillingModule.exists({ key: def.key })) continue;
    await BillingModule.create({ key: def.key, name: def.name, description: def.description, sortOrder: def.sortOrder, availability: def.availability, prices: [] });
    console.log(`[billing] seeded module "${def.key}" (no price yet — set it in the SuperAdmin console)`);
  }
  invalidateModuleCache();
}

// ─── prices ────────────────────────────────────────────────────────────────

/** The tier's current monthly price in a currency (interval 'month', active, newest version). */
export function activeTierPrice(plan: IPlan | undefined, currency: BillingCurrency): IPlanPrice | undefined {
  return plan?.prices
    .filter((p) => p.isActive && p.currency === currency && (p.interval || 'month') === 'month')
    .sort((a, b) => b.version - a.version)[0];
}

/** Monthly price of a usage tier: the Base tier is always 0; others need an active price. */
export function tierMonthlyPrice(plan: IPlan | undefined, currency: BillingCurrency): { amountMinor: number; version?: number } | undefined {
  if (plan?.code === BASE_TIER) return { amountMinor: 0 };
  const p = activeTierPrice(plan, currency);
  return p ? { amountMinor: p.amountMinor, version: p.version } : undefined;
}

/** Module availability as the SuperAdmin set it in the DB (falls back to the code default). */
export function availabilityFrom(catalogue: Map<string, IBillingModule>) {
  return (key: ModuleKey): ModuleAvailability | undefined => catalogue.get(key)?.availability;
}

export function activeModulePrice(mod: IBillingModule | undefined, currency: BillingCurrency): IModulePrice | undefined {
  return mod?.prices.filter((p) => p.isActive && p.currency === currency).sort((a, b) => b.version - a.version)[0];
}

export interface QuoteRequest {
  /** Usage tier; omitted = Base (₹0). */
  tierCode?: string | null;
  modules: unknown;
  seats: unknown;
  billingType: BillingType;
  termMonths?: number;
  couponCode?: string | null;
  currency: BillingCurrency;
  /** GST applies (Indian buyer)? Defaults to INR = GST. */
  gst?: boolean;
  /** false for the anonymous calculator (no minimum-charge check). */
  purchase?: boolean;
  /** The card-less free trial: nothing is bought, so the modules' per-term selling rules don't apply. */
  trial?: boolean;
  /** Coupon guessing-guard key for anonymous callers (e.g. 'ip:1.2.3.4'). */
  couponGuardKey?: string;
  /** An EXTRA purchase (seats + modules on top of a running plan): a one-off 1-month term is allowed, and no coupon. */
  extra?: boolean;
}

/** Everything needed to price the same choices at any billing term (the term picker needs all four). */
export interface PriceContext {
  currency: BillingCurrency;
  gst: boolean;
  pricingVersion: string;
  seat: { listUnitMinor: number; percent: number; version?: number };
  tier: { code: string; listMonthlyMinor: number; percent: number; version?: number };
  modules: { key: string; listMonthlyMinor: number; percent: number; version?: number }[];
  /** Billing terms (months) every chosen module is sold for. Unset = all (tests and old callers). */
  allowedTerms?: number[];
  settings: Pick<IPricingSettings, 'termOffers'> & { maxCombinedDiscountPercent?: number };
}

export interface QuoteResult {
  quote: Quote;
  lines: QuoteLine[];
  tierCode: PlanTier;
  modules: ModuleKey[];
  seats: number;
  coupon: ICoupon | null;
  plan: IPlan;
  pricing: PriceContext;
}

/**
 * Price a context at one billing term: each item's offer discount, then the term's. The seat,
 * module and tier prices that come out are what the customer pays per month at that term.
 */
export function buildQuoteAt(ctx: PriceContext, seats: number, termMonths: number, coupon?: { code: string; type: 'percent' | 'fixed'; value: number; maxDiscountMinor?: number | null } | null): Quote {
  const termPct = termOfferFor(ctx.settings, termMonths).discountPercent;
  return buildQuote({
    currency: ctx.currency,
    seats: { count: seats, unitMinor: offerPrice(ctx.seat.listUnitMinor, ctx.seat.percent, termPct), listUnitMinor: ctx.seat.listUnitMinor, version: ctx.seat.version },
    tier: { code: ctx.tier.code, monthlyMinor: offerPrice(ctx.tier.listMonthlyMinor, ctx.tier.percent, termPct), listMonthlyMinor: ctx.tier.listMonthlyMinor, version: ctx.tier.version },
    modules: ctx.modules.map((m) => ({ key: m.key, monthlyMinor: offerPrice(m.listMonthlyMinor, m.percent, termPct), listMonthlyMinor: m.listMonthlyMinor, version: m.version })),
    termMonths,
    coupon: coupon ?? null,
    maxCombinedDiscountPercent: ctx.settings.maxCombinedDiscountPercent ?? null,
    gst: ctx.gst,
    pricingVersion: ctx.pricingVersion,
  });
}

/** Validate a seat count against the SuperAdmin's min / max. Throws BillingError. Pure apart from the settings passed in. */
export function validateSeats(raw: unknown, settings: { minSeats: number; maxSeats: number }): number {
  const n = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isInteger(n)) {
    throw new BillingError(422, 'SEATS_REQUIRED', `Choose how many seats you need (${settings.minSeats}–${settings.maxSeats}, seats in total, you the owner included)`, { minSeats: settings.minSeats, maxSeats: settings.maxSeats });
  }
  if (n < settings.minSeats) throw new BillingError(422, 'SEATS_BELOW_MINIMUM', `At least ${settings.minSeats} paid seat${settings.minSeats === 1 ? '' : 's'} (you the owner included)`, { minSeats: settings.minSeats });
  if (n > settings.maxSeats) throw new BillingError(422, 'SEATS_ABOVE_MAXIMUM', `More than ${settings.maxSeats} seats? Talk to our sales team for a custom plan.`, { maxSeats: settings.maxSeats, salesContact: true });
  return n;
}

/** Validate a purchase request against the catalogue and price it. Throws BillingError with a precise code. */
export async function quotePurchase(workspaceId: Id | null, req: QuoteRequest): Promise<QuoteResult> {
  const tierCode = (req.tierCode ? String(req.tierCode).trim().toLowerCase() : BASE_TIER) as PlanTier;
  const [plans, settings, catalogue] = await Promise.all([getPlans(), getPricingSettings(), getModules()]);
  const plan = plans.get(tierCode);
  if (!plan || !isSellableTier(plan)) throw new BillingError(422, 'TIER_NOT_PURCHASABLE', 'Choose one of the available usage tiers');
  const tierPrice = tierMonthlyPrice(plan, req.currency);
  if (!tierPrice) throw new BillingError(422, 'PRICE_NOT_AVAILABLE', `The ${plan.name} tier has no ${req.currency} price yet`);

  // An extra purchase may be modules only ("Add modules"): zero seats is allowed there, but then at least one module is needed.
  const modulesOnly = req.extra === true && req.seats !== undefined && req.seats !== null && req.seats !== '' && Number(req.seats) === 0;
  const seats = modulesOnly ? 0 : validateSeats(req.seats, settings);
  const seatPrice = activeSeatPrice(settings, req.currency);
  if (!seatPrice) throw new BillingError(422, 'SEAT_PRICE_NOT_SET', `No ${req.currency} seat price is set yet`);

  const { modules, unknown, unavailable } = normaliseModules(req.modules, availabilityFrom(catalogue));
  if (unknown.length) throw new BillingError(422, 'UNKNOWN_MODULE', `Unknown module: ${unknown.join(', ')}`, { unknown });
  if (unavailable.length) throw new BillingError(422, 'MODULE_NOT_AVAILABLE', `Not available yet: ${unavailable.map((k) => catalogue.get(k)?.name || moduleDef(k)?.name || k).join(', ')}`, { unavailable });
  // A module the SuperAdmin switched off for the whole platform can't be bought or started.
  const switchedOff = await disabledModules();
  const gone = modules.filter((k) => switchedOff.includes(k));
  if (gone.length) throw new BillingError(422, 'MODULE_NOT_AVAILABLE', `Not available: ${gone.map((k) => catalogue.get(k)?.name || moduleDef(k)?.name || k).join(', ')}`, { unavailable: gone });
  if (!modules.length && (!req.extra || modulesOnly)) throw new BillingError(422, 'MODULES_REQUIRED', 'Choose at least one module');

  const priced: PriceContext['modules'] = [];
  const existing = definedTerms(settings);
  let allowedTerms: number[] = [...existing];
  const missingPrice: string[] = [];
  for (const key of modules) {
    const mod = catalogue.get(key);
    if (!mod || !mod.isActive) { missingPrice.push(key); continue; }
    const price = activeModulePrice(mod, req.currency);
    if (!price) { missingPrice.push(key); continue; }
    priced.push({ key, listMonthlyMinor: price.amountMinor, percent: mod.discountPercent || 0, version: price.version });
    allowedTerms = allowedTerms.filter((t) => termsOrAll(mod.allowedTerms, existing).includes(t));
  }
  if (missingPrice.length) {
    throw new BillingError(422, 'MODULE_PRICE_NOT_SET', `No ${req.currency} price is set for: ${missingPrice.join(', ')}`, { modules: missingPrice });
  }

  let termMonths = 1;
  if (req.billingType === 'prepaid') {
    if (!isPrepaidTerm(req.termMonths) && !(req.extra && Number(req.termMonths) === 1)) throw new BillingError(422, 'INVALID_TERM', 'Choose one of the durations on offer');
    termMonths = Number(req.termMonths);
  }
  // The SuperAdmin sets, per module, which billing terms it is sold for; a plan needs a term every chosen module allows.
  if (!req.trial && !allowedTerms.includes(termMonths)) {
    throw new BillingError(422, 'INVALID_TERM', allowedTerms.length ? 'That billing term isn’t offered for the modules you chose' : 'The modules you chose aren’t sold for the same billing term', { terms: allowedTerms });
  }

  const coupon = req.couponCode && !req.extra
    ? await findUsableCoupon(String(req.couponCode), { workspaceId, billingType: req.billingType, currency: req.currency, guardKey: req.couponGuardKey, termMonths })
    : null;

  // Offer discounts (item, then billing term) are applied here, so everything downstream — the snapshot,
  // the mandate, invoices, proration — sees the price the customer actually pays.
  const pricing: PriceContext = {
    currency: req.currency,
    gst: req.gst ?? req.currency === 'INR',
    pricingVersion: settings.pricingVersion,
    seat: { listUnitMinor: seatPrice.amountMinor, percent: settings.seatDiscountPercent || 0, version: seatPrice.version },
    tier: { code: plan.code, listMonthlyMinor: tierPrice.amountMinor, percent: plan.discountPercent || 0, version: tierPrice.version },
    modules: priced,
    allowedTerms,
    settings,
  };
  // Monthly: the coupon discounts one month's charge, so price it on one month.
  const quote = buildQuoteAt(pricing, seats, termMonths, coupon ? { code: coupon.code, type: coupon.type, value: coupon.value, maxDiscountMinor: coupon.maxDiscountMinor ?? null } : null);
  // Prepaid is one gateway order — it can't be ₹0. Monthly is different: the coupon only touches the
  // first paid month, and a month under ₹1 is settled without a debit by the charge scheduler
  // ("first month free"), so only the regular monthly charge must be chargeable.
  const chargeable = req.billingType === 'prepaid' ? quote.totalMinor : (quote.recurring?.totalMinor ?? quote.totalMinor);
  if (req.purchase !== false && chargeable < MIN_CHARGE_MINOR) {
    throw new BillingError(422, 'AMOUNT_TOO_SMALL', req.billingType === 'prepaid' && quote.discountMinor > 0
      ? 'This coupon takes the total below the minimum charge, so it can’t be used on a prepaid plan'
      : 'The total is below the minimum charge', { totalMinor: quote.totalMinor });
  }
  const lines = quoteLines(quote, {
    seat: `Seats × ${seats}`,
    modules: Object.fromEntries(modules.map((k) => [k, catalogue.get(k)?.name || moduleDef(k)?.name || k])),
    tier: `${plan.name} usage tier`,
  });
  return { quote, lines, tierCode: plan.code, modules, seats, coupon, plan, pricing };
}

/** The same configuration priced for monthly and every prepaid term (no coupon), with each term's own offer, for the term picker. */
export async function termOptions(r: QuoteResult) {
  const offers = allTermOffers(r.pricing.settings);
  const allowed = r.pricing.allowedTerms;
  return definedTerms(r.pricing.settings).filter((t) => !allowed || allowed.includes(t)).map((termMonths) => {
    const q = buildQuoteAt(r.pricing, r.seats, termMonths, null);
    const offer = offers.find((o) => o.termMonths === termMonths);
    return {
      termMonths, billingType: termMonths === 1 ? 'recurring' as const : 'prepaid' as const,
      monthlyMinor: q.monthlyMinor, listMonthlyMinor: q.listMonthlyMinor,
      grossMinor: q.grossMinor, listGrossMinor: q.listGrossMinor, offPercent: q.offPercent,
      termDiscountPercent: offer?.discountPercent || 0, badge: offer?.badge || null,
      taxMinor: q.taxMinor, totalMinor: q.totalMinor,
    };
  });
}

/** One trial per workspace, monthly only, never after a paid purchase. */
export async function isTrialEligible(workspaceId: Id, owner: { billing?: { trialUsedAt?: Date } }): Promise<boolean> {
  if (owner.billing?.trialUsedAt) return false;
  const paidBefore = await Subscription.exists({ workspaceId, $or: [{ paidCount: { $gt: 0 } }, { trialStart: { $exists: true } }] });
  return !paidBefore;
}

/** What a usage tier gives, for the calculator's tier cards. */
export function usageOf(plan: IPlan): Record<string, number | null> {
  const l: any = plan.limits || {};
  return Object.fromEntries(USAGE_LIMIT_KEYS.map((k) => [k, l[k] ?? null]));
}

/**
 * The public catalogue for one currency — GET /api/v1/pricing/config (no
 * login) and GET /api/billing/plans. Prices are GST-exclusive minor units;
 * null = not on sale in this currency yet.
 */
export async function catalogueFor(currency: BillingCurrency) {
  const [plans, modules, settings, switchedOff] = await Promise.all([getPlans(), getModules(), getPricingSettings(), disabledModules()]);
  const seatPrice = activeSeatPrice(settings, currency);
  const tiers = [...plans.values()]
    .filter((p) => isSellableTier(p))
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((p) => {
      const price = tierMonthlyPrice(p, currency);
      const pct = p.code === BASE_TIER ? 0 : (p.discountPercent || 0);
      return {
        code: p.code, name: p.name, description: p.description, isBase: p.code === BASE_TIER, included: p.code === BASE_TIER,
        trialDays: p.trialDays, usage: usageOf(p), limits: p.limits,
        monthlyMinor: price?.amountMinor ?? null, priceVersion: price?.version ?? null,
        discountPercent: pct,
        offerMonthlyMinor: price ? offerPrice(price.amountMinor, pct, 0) : null,
      };
    });
  const mods = MODULE_DEFS.filter((def) => !switchedOff.includes(def.key)).map((def) => {
    const row = modules.get(def.key);
    const price = activeModulePrice(row, currency);
    const availability = row?.availability || def.availability;
    const pct = row?.discountPercent || 0;
    return {
      key: def.key,
      name: row?.name || def.name,
      description: row?.description || def.description,
      sortOrder: row?.sortOrder ?? def.sortOrder,
      availability,
      purchasable: availability === 'live' && row?.isActive !== false && !!price,
      /** Billing terms (months) this module is sold for. */
      allowedTerms: termsOrAll(row?.allowedTerms, definedTerms(settings)),
      monthlyMinor: price?.amountMinor ?? null,
      priceVersion: price?.version ?? null,
      discountPercent: pct,
      offerMonthlyMinor: price ? offerPrice(price.amountMinor, pct, 0) : null,
    };
  }).sort((a, b) => a.sortOrder - b.sortOrder);
  const seatPct = settings.seatDiscountPercent || 0;
  const baseTrial = plans.get(BASE_TIER)?.trialDays;
  return {
    currency,
    pricingVersion: settings.pricingVersion,
    seat: {
      monthlyMinor: seatPrice?.amountMinor ?? null, priceVersion: seatPrice?.version ?? null,
      discountPercent: seatPct,
      offerMonthlyMinor: seatPrice ? offerPrice(seatPrice.amountMinor, seatPct, 0) : null,
      minSeats: settings.minSeats, maxSeats: settings.maxSeats, ownerCountsAsSeat: true, freeOwnerSeat: false,
    },
    tiers,
    modules: mods,
    termOffers: allTermOffers(settings),
    trialDays: typeof baseTrial === 'number' ? baseTrial : 30,
    defaultTierCode: BASE_TIER,
    terms: definedTerms(settings).map((t) => ({ billingType: t === 1 ? 'recurring' : 'prepaid', termMonths: t })),
  };
}
