/**
 * Small helpers shared by recurringEngine, prepaidService and
 * subscriptionService (kept apart so those don't import each other at load).
 */
import mongoose from 'mongoose';
import Subscription, { ISubscription, IPriceSnapshot, SubscriptionStatus } from '../../models/Subscription';
import { BillingCurrency, PlanTier, isSellableTier, FREE_OWNER_SEATS } from '../../config/plans';
import { GatewayCode, mandateCeilingMultiplier } from '../../config/payments';
import { normaliseModules, moduleDef, canonicalModuleKey } from '../../config/billingModules';
import { eligibleGateways } from './gatewayRegistry';
import { BillingError } from './billingSupport';
import { Quote, taxFor, mandateCeiling, snapshotGst, TaxBasis, offerPrice } from './pricing';
import { addInterval, anchorDayOf } from './proration';
import { getModules, activeModulePrice, tierMonthlyPrice, availabilityFrom, validateSeats } from './catalogService';
import { getPricingSettings, activeSeatPrice, termOfferFor } from './pricingSettings';
import { getPlans, seatsUsed } from '../entitlementService';
import { seatBlocksOf, seatFieldsFor, seatsMonthlyOf, resizeSeatBlocks } from './seatBlocks';

type Id = string | mongoose.Types.ObjectId;
const DAY = 86_400_000;

/** The workspace's MAIN plan. Extra purchases (isExtra) are separate subscriptions and never answer this. */
export async function liveSubscription(workspaceId: Id, statuses: SubscriptionStatus[] = ['trialing', 'active', 'past_due']) {
  return Subscription.findOne({ workspaceId, isExtra: { $ne: true }, status: { $in: statuses } }).sort({ createdAt: -1 });
}

export async function scheduledSubscription(workspaceId: Id) {
  return Subscription.findOne({ workspaceId, isExtra: { $ne: true }, status: 'scheduled' });
}

/** Extra monthly purchases that are not finished (for the pool and its actions). */
export async function liveExtras(workspaceId: Id, statuses: SubscriptionStatus[] = ['trialing', 'active', 'past_due']) {
  return Subscription.find({ workspaceId, isExtra: true, status: { $in: statuses } }).sort({ createdAt: 1 });
}

/** One extra purchase of this workspace, by id (a stranger's id, or the main plan, answers null). */
export async function extraSubscription(workspaceId: Id, id: unknown) {
  if (!id || !mongoose.Types.ObjectId.isValid(String(id))) return null;
  return Subscription.findOne({ _id: String(id), workspaceId, isExtra: true });
}

export async function assertGatewayAllowed(currency: BillingCurrency, gateway: string): Promise<GatewayCode> {
  const options = await eligibleGateways(currency);
  const hit = options.find((o) => o.code === gateway);
  if (!hit) {
    throw new BillingError(422, 'GATEWAY_NOT_AVAILABLE', `That payment option isn't available for ${currency} right now`, { available: options.map((o) => o.code) });
  }
  return hit.code;
}

export function snapshotFromQuote(q: Quote, extra: { configurationId?: string; coupon?: { type: 'percent' | 'fixed'; value: number; maxDiscountMinor?: number | null } | null } = {}): IPriceSnapshot {
  return {
    currency: q.currency,
    ...(q.seats ? { seats: q.seats, seatPriceMinor: q.seatPriceMinor, seatVersion: q.seatVersion } : {}),
    tierCode: q.tierCode as PlanTier,
    tierMonthlyMinor: q.tierMonthlyMinor,
    tierVersion: q.tierVersion,
    modules: q.modules.map((m) => ({ key: m.key, monthlyMinor: m.monthlyMinor, version: m.version })),
    monthlyMinor: q.monthlyMinor,
    listMonthlyMinor: q.listMonthlyMinor,
    termMonths: q.termMonths,
    grossMinor: q.grossMinor,
    couponCode: q.couponCode,
    // The coupon's terms travel with the snapshot so a monthly percent coupon is worked out at charge time (F06).
    ...(q.couponCode && q.discountMinor > 0 && extra.coupon ? { couponType: extra.coupon.type, couponValue: extra.coupon.value, ...(extra.coupon.maxDiscountMinor ? { couponMaxDiscountMinor: extra.coupon.maxDiscountMinor } : {}) } : {}),
    discountMinor: q.discountMinor,
    taxableMinor: q.taxableMinor,
    taxMinor: q.taxMinor,
    totalMinor: q.totalMinor,
    gst: q.gst,
    pricingVersion: q.pricingVersion,
    ...(extra.configurationId ? { configurationId: extra.configurationId } : {}),
  };
}

/** A purchase must cover everyone already holding a seat: the seats bought include the owner's own. */
export async function assertSeatsCoverTeam(workspaceId: Id, seats: number): Promise<void> {
  const used = await seatsUsed(workspaceId);
  if (seats + FREE_OWNER_SEATS < used) {
    throw new BillingError(422, 'SEATS_BELOW_TEAM_SIZE', `${used} people already hold a seat in your workspace (you included) — choose at least ${used - FREE_OWNER_SEATS} seats, or remove people first`, { used, seats, needed: used - FREE_OWNER_SEATS });
  }
}

/** Whether this subscription's charges carry GST (from its snapshot; v2 rows: INR = GST). */
export function subGst(sub: Pick<ISubscription, 'priceSnapshot' | 'currency'>): boolean {
  return sub.priceSnapshot ? snapshotGst(sub.priceSnapshot) : sub.currency === 'INR';
}

/** Monthly subtotal (GST-exclusive) a recurring subscription is billed at today. */
export function monthlyOf(sub: Pick<ISubscription, 'priceSnapshot' | 'amountMinor' | 'interval'>): number {
  if (sub.priceSnapshot?.monthlyMinor !== undefined) return sub.priceSnapshot.monthlyMinor;
  return sub.interval === 'year' ? Math.round(sub.amountMinor / 12) : sub.amountMinor;
}

/** Mandate ceiling for a monthly subtotal: multiplier × the GST-inclusive monthly total. */
export function mandateMaxFor(monthlyMinor: number, basis: TaxBasis): number {
  return mandateCeiling(taxFor(monthlyMinor, basis).totalMinor, mandateCeilingMultiplier());
}

/** The billing period the next monthly charge pays for. */
export function periodForNextCharge(sub: Pick<ISubscription, 'status' | 'paidCount' | 'trialEnd' | 'currentPeriodStart' | 'currentPeriodEnd' | 'nextChargeAt'> & { billingAnchorDay?: number }, now = new Date()): { start: Date; end: Date } {
  // First charge of a plan that started without a trial: it pays for the period already running.
  if (sub.paidCount === 0 && sub.status !== 'trialing' && sub.currentPeriodStart && sub.currentPeriodEnd && sub.currentPeriodEnd.getTime() > now.getTime() + DAY) {
    return { start: sub.currentPeriodStart, end: sub.currentPeriodEnd };
  }
  const start = sub.currentPeriodEnd || sub.trialEnd || sub.nextChargeAt || now;
  // Counted from the billing day the cycle started on, so a short month doesn't move it (F10).
  return { start, end: addInterval(start, 'month', 1, anchorDayOf(sub, start)) };
}

/**
 * Price a change of seats, modules and/or usage tier against an existing
 * snapshot. What the customer keeps stays at the price they bought it at
 * (including the per-seat price when only the seat COUNT changes); anything
 * new (an added module, a different tier) is at today's catalogue price.
 *
 * A v2 snapshot (no seat block — its tier price INCLUDED seats) keeps the v2
 * shape for a modules-only change. It is converted to v3 when seats are asked
 * for or the tier changes: seats = what was asked, else `v2Seats` (the seats
 * the old tier included), at today's seat price, and the tier at today's v3
 * tier price. Modules keep their bought price.
 */
export async function snapshotForChange(current: IPriceSnapshot, input: { tierCode?: string | null; modules: unknown; seats?: unknown }, opts: { v2Seats?: number | null } = {}): Promise<IPriceSnapshot> {
  const tierCode = (input.tierCode ? String(input.tierCode).toLowerCase() : current.tierCode) as PlanTier;
  const allPlans = await getPlans();
  // The tier a workspace already has stays valid even if it has since been hidden from sale.
  if (tierCode !== current.tierCode && !isSellableTier(allPlans.get(tierCode))) throw new BillingError(422, 'TIER_NOT_PURCHASABLE', 'Choose one of the available usage tiers');
  const catalogue = await getModules();
  const { modules, unknown, unavailable } = normaliseModules(input.modules, availabilityFrom(catalogue));
  // A module the workspace already has stays allowed even if it was since switched to coming_soon.
  const keptUnavailable = unavailable.filter((k) => current.modules.some((m) => canonicalModuleKey(m.key) === k));
  const stillUnavailable = unavailable.filter((k) => !keptUnavailable.includes(k as any));
  if (unknown.length) throw new BillingError(422, 'UNKNOWN_MODULE', `Unknown module: ${unknown.join(', ')}`, { unknown });
  if (stillUnavailable.length) throw new BillingError(422, 'MODULE_NOT_AVAILABLE', `Not available yet: ${stillUnavailable.map((k) => moduleDef(k)?.name || k).join(', ')}`, { unavailable: stillUnavailable });
  const wanted = [...modules, ...keptUnavailable as any[]];
  if (!wanted.length) throw new BillingError(422, 'MODULES_REQUIRED', 'Keep at least one module');
  const currency = current.currency as BillingCurrency;
  const settings = await getPricingSettings();
  // Anything new is priced at today's offer for the plan's own billing term; what is kept stays as bought.
  const termPct = termOfferFor(settings, current.termMonths || 1).discountPercent;

  const seatsAsked = input.seats !== undefined && input.seats !== null && input.seats !== '';
  const v2 = !current.seats && (seatsAsked || tierCode !== current.tierCode);
  // Seats: omitted = keep the current count (v2 conversion: the seats the old tier included).
  let seats = current.seats;
  let seatPriceMinor = current.seatPriceMinor;
  let seatVersion = current.seatVersion;
  const askedSeats = seatsAsked ? input.seats : (v2 ? opts.v2Seats : undefined);
  if (askedSeats !== undefined && askedSeats !== null) seats = validateSeats(askedSeats, settings);
  if (v2) {
    if (!seats) throw new BillingError(422, 'SEATS_REQUIRED', 'Choose how many seats you need — your plan moves to seat-based pricing', { minSeats: settings.minSeats, maxSeats: settings.maxSeats });
    const sp = activeSeatPrice(settings, currency);
    if (!sp) throw new BillingError(422, 'SEAT_PRICE_NOT_SET', `No ${currency} seat price is set yet`);
    seatPriceMinor = offerPrice(sp.amountMinor, settings.seatDiscountPercent || 0, termPct);
    seatVersion = sp.version;
  }

  let tierMonthlyMinor = current.tierMonthlyMinor;
  let tierVersion = current.tierVersion;
  if (tierCode !== current.tierCode || v2) {
    const plan = allPlans.get(tierCode);
    const price = tierMonthlyPrice(plan, currency);
    if (!plan || !price) throw new BillingError(422, 'PRICE_NOT_AVAILABLE', `The ${tierCode} tier has no ${currency} price yet`);
    tierMonthlyMinor = offerPrice(price.amountMinor, plan.discountPercent || 0, termPct);
    tierVersion = price.version;
  }
  const items: IPriceSnapshot['modules'] = [];
  for (const key of wanted) {
    const kept = current.modules.find((m) => canonicalModuleKey(m.key) === key);
    if (kept) { items.push({ ...kept, key }); continue; }
    const price = activeModulePrice(catalogue.get(key), currency);
    if (!price || catalogue.get(key)?.isActive === false) throw new BillingError(422, 'MODULE_PRICE_NOT_SET', `No ${currency} price is set for: ${key}`, { modules: [key] });
    items.push({ key, monthlyMinor: offerPrice(price.amountMinor, catalogue.get(key)?.discountPercent || 0, termPct), version: price.version });
  }
  // F15: seats the customer already has keep their price; seats ADDED now pay today's seat price (as their own block).
  let seatFields: ReturnType<typeof seatFieldsFor> = null;
  if (seats && seatPriceMinor !== undefined) {
    let blocks = seatBlocksOf({ seats: current.seats, seatPriceMinor: current.seatPriceMinor, seatVersion: current.seatVersion, seatBlocks: current.seatBlocks });
    if (v2 || !blocks.length) blocks = [{ count: seats, unitMinor: seatPriceMinor, version: seatVersion }];
    else if (seats !== current.seats) {
      const sp = activeSeatPrice(settings, currency);
      if (seats > (current.seats || 0) && !sp) throw new BillingError(422, 'SEAT_PRICE_NOT_SET', `No ${currency} seat price is set yet`);
      blocks = resizeSeatBlocks(blocks, seats, sp ? { unitMinor: offerPrice(sp.amountMinor, settings.seatDiscountPercent || 0, termPct), version: sp.version } : { unitMinor: seatPriceMinor, version: seatVersion });
    }
    seatFields = seatFieldsFor(blocks);
  }
  const seatsMonthly = seatFields ? seatsMonthlyOf({ seats: seatFields.seats, seatPriceMinor: seatFields.seatPriceMinor, seatBlocks: seatFields.seatBlocks }) : 0;
  const monthlyMinor = seatsMonthly + tierMonthlyMinor + items.reduce((s, m) => s + m.monthlyMinor, 0);
  const gst = snapshotGst(current);
  const amounts = taxFor(monthlyMinor, gst);
  return {
    currency,
    ...(seatFields ? seatFields : {}),
    tierCode, tierMonthlyMinor, tierVersion, modules: items,
    monthlyMinor, termMonths: 1, grossMinor: monthlyMinor, discountMinor: 0, ...amounts,
    gst, pricingVersion: settings.pricingVersion, configurationId: current.configurationId,
  };
}

/**
 * Today's catalogue prices for exactly what a subscription has (SuperAdmin
 * "move to current prices"). A v2 snapshot has no seat block, so the caller
 * must say how many seats it moves to (`seats`).
 */
export async function snapshotAtCurrentPrices(current: IPriceSnapshot, opts: { seats?: number | null } = {}): Promise<IPriceSnapshot> {
  const currency = current.currency as BillingCurrency;
  const plan = (await getPlans()).get(current.tierCode);
  const tier = tierMonthlyPrice(plan, currency);
  if (!tier) throw new BillingError(422, 'PRICE_NOT_AVAILABLE', `The ${current.tierCode} tier has no ${currency} price`);
  const [catalogue, settings] = await Promise.all([getModules(), getPricingSettings()]);
  const termPct = termOfferFor(settings, current.termMonths || 1).discountPercent;
  const tierOffer = offerPrice(tier.amountMinor, plan?.discountPercent || 0, termPct);
  const items = current.modules.map((m) => {
    const key = canonicalModuleKey(m.key) || m.key;
    const price = activeModulePrice(catalogue.get(key), currency);
    return price ? { key, monthlyMinor: offerPrice(price.amountMinor, catalogue.get(key)?.discountPercent || 0, termPct), version: price.version } : { ...m, key };
  });
  const seats = current.seats || opts.seats || undefined;
  if (!seats) throw new BillingError(422, 'SEATS_REQUIRED', 'This plan is on the previous (seat-inclusive) pricing — say how many seats it moves to');
  const sp = activeSeatPrice(settings, currency);
  if (!sp) throw new BillingError(422, 'SEAT_PRICE_NOT_SET', `No ${currency} seat price is set yet`);
  const seatPriceMinor = offerPrice(sp.amountMinor, settings.seatDiscountPercent || 0, termPct);
  const seatsMonthly = seats * seatPriceMinor;
  const monthlyMinor = seatsMonthly + tierOffer + items.reduce((s, m) => s + m.monthlyMinor, 0);
  const gst = snapshotGst(current);
  return {
    ...current,
    seats, seatPriceMinor, seatVersion: sp.version,
    tierMonthlyMinor: tierOffer, tierVersion: tier.version, modules: items, monthlyMinor, termMonths: 1, grossMinor: monthlyMinor,
    discountMinor: 0, ...taxFor(monthlyMinor, gst), gst, pricingVersion: settings.pricingVersion,
  };
}

/** A snapshot for a legacy (v1) monthly subscription, so it can move onto our engine. */
export function legacySnapshot(sub: ISubscription): IPriceSnapshot {
  const monthly = monthlyOf(sub);
  const currency = sub.currency as BillingCurrency;
  return {
    currency, tierCode: sub.planCode, tierMonthlyMinor: monthly, modules: [], monthlyMinor: monthly,
    termMonths: 1, grossMinor: monthly, discountMinor: 0, ...taxFor(monthly, currency),
  };
}

export function ownerOrAdminActor(req: { accountType?: string; userId?: string }): string {
  return req.accountType === 'member' ? `admin:${req.userId}` : `owner:${req.userId}`;
}
