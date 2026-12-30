/**
 * Per-resource usage add-on pricing (see config/addOns.ts, models/AddOnPricing.ts).
 * Pure helpers first (unit-tested in tests/addOnPricing.test.ts), then the cached DB read.
 *
 * price = quantity × price of ONE unit, less a GRADUATED discount: each range's percent applies only to the units that
 * fall inside that range (F09), so a bigger order can never cost less than a smaller one.
 */
import AddOnPricing, { IAddOnDiscount } from '../../models/AddOnPricing';
import { ADDON_DEFS, ADDON_RESOURCES, AddOnDef, AddOnResource, BillingTermMonths, isMeteredAddOn, termsOrAll } from '../../config/addOns';
import type { BillingCurrency } from '../../config/plans';
import { BillingError } from './billingSupport';
import { getPricingSettings, definedTerms as definedTermsOf } from './pricingSettings';

// ─── pure ──────────────────────────────────────────────────────────────────

export interface AddOnLimits { minQty: number; maxQty: number; stepQty: number }

/** The discount % for a quantity: the highest range it reaches (so a shared boundary goes to the higher range). 0 outside every range. */
export function discountPercentFor(discounts: IAddOnDiscount[], qty: number): number {
  const sorted = [...discounts].sort((a, b) => a.fromQty - b.fromQty);
  let hit = 0;
  for (const d of sorted) {
    const within = qty >= d.fromQty && (d.toQty == null || qty <= d.toQty);
    if (within) hit = d.percent;
  }
  return hit;
}

/** One slab of a graduated quote: the units of the order that fall in one discount range. */
export interface AddOnSlab {
  fromUnit: number;          // first unit of the order in this slab (1-based)
  toUnit: number;            // last unit
  units: number;
  percent: number;
  grossMinor: number;        // units × unit price
  discountMinor: number;     // exact for the slab (may be fractional); only the TOTAL is rounded
}

export interface AddOnPrice {
  unitPrice: number;          // major units, list price of one
  grossMinor: number;         // quantity × unit price
  discountPercent: number;    // the effective percent off the whole order (discount ÷ gross)
  discountMinor: number;      // sum of the slabs' discounts, rounded once
  priceMinor: number;         // what the customer pays before GST
  effectiveUnitPrice: number; // major units after the discount
  /** The breakdown, so the quote can show how each range was applied. */
  slabs: AddOnSlab[];
}

/**
 * Split `qty` units (numbered 1…qty) into slabs by the discount ranges. A unit that sits on a shared boundary
 * takes the higher range (see discountPercentFor). Pure.
 */
export function slabsFor(unitPrice: number, discounts: IAddOnDiscount[], qty: number): AddOnSlab[] {
  if (!(qty > 0)) return [];
  // Every point where the percent can change: the start of a range, and the unit after its end.
  const points = new Set<number>([1, qty + 1]);
  for (const d of discounts) {
    if (d.fromQty > 1 && d.fromQty <= qty) points.add(d.fromQty);
    if (d.toQty != null && d.toQty + 1 > 1 && d.toQty + 1 <= qty) points.add(d.toQty + 1);
  }
  const cuts = [...points].sort((a, b) => a - b);
  const slabs: AddOnSlab[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const from = cuts[i], to = cuts[i + 1] - 1;
    const units = to - from + 1;
    const percent = discountPercentFor(discounts, from);
    const unitMinor = unitPrice * 100;
    const last = slabs[slabs.length - 1];
    // Adjacent slabs with the same percent are one slab.
    if (last && last.percent === percent) {
      last.toUnit = to; last.units += units; last.grossMinor += units * unitMinor; last.discountMinor += (units * unitMinor * percent) / 100;
    } else {
      slabs.push({ fromUnit: from, toUnit: to, units, percent, grossMinor: units * unitMinor, discountMinor: (units * unitMinor * percent) / 100 });
    }
  }
  return slabs;
}

/** Price `qty` (display unit) from the price of one and the discount ranges. All money in minor units, GST-exclusive. */
export function addOnPrice(unitPrice: number, discounts: IAddOnDiscount[], qty: number): AddOnPrice {
  const grossMinor = Math.round(qty * unitPrice * 100);
  const slabs = slabsFor(unitPrice, discounts, qty);
  // Add up the discount of every slab, then round ONCE.
  const discountMinor = Math.min(grossMinor, Math.round(slabs.reduce((s, x) => s + x.discountMinor, 0)));
  const priceMinor = grossMinor - discountMinor;
  const discountPercent = grossMinor > 0 ? Math.round((discountMinor / grossMinor) * 10_000) / 100 : 0;
  return {
    unitPrice, grossMinor, discountPercent, discountMinor, priceMinor,
    effectiveUnitPrice: qty > 0 ? priceMinor / 100 / qty : unitPrice,
    slabs: slabs.map((s) => ({ ...s, grossMinor: Math.round(s.grossMinor), discountMinor: Math.round(s.discountMinor) })),
  };
}

/** Why a quantity can't be bought, or null. Whole numbers only, inside min / max, on the step. */
export function quantityProblem(limits: AddOnLimits, qty: unknown): string | null {
  const n = Number(qty);
  if (qty === undefined || qty === null || qty === '' || !Number.isInteger(n)) return 'Enter a whole number';
  if (n < limits.minQty) return `The minimum is ${limits.minQty.toLocaleString('en-IN')}`;
  if (n > limits.maxQty) return `The maximum is ${limits.maxQty.toLocaleString('en-IN')}`;
  if ((n - limits.minQty) % limits.stepQty !== 0) return `Choose a multiple of ${limits.stepQty.toLocaleString('en-IN')}`;
  return null;
}

/** What a purchase grants, in the shape UsageAddOn.usage expects (storage in bytes). */
export function usageFor(def: AddOnDef, qty: number) {
  return {
    aiCredits: 0, emailCredits: 0, storageBytes: 0, whatsappCredits: 0,
    [def.resource]: Math.round(qty * def.bytesPerUnit),
  } as { aiCredits: number; emailCredits: number; storageBytes: number; whatsappCredits: number };
}

/** "5,000 emails", "10 GB storage" — shown on the invoice line and in notifications. */
export function addOnName(def: AddOnDef, qty: number): string {
  const n = qty.toLocaleString('en-IN');
  return def.resource === 'storageBytes' ? `${n} GB storage` : `${n} ${def.unitNoun}`;
}

// ─── resolved config (code defaults + SuperAdmin overrides) ─────────────────

export interface ResolvedAddOn extends AddOnLimits {
  def: AddOnDef;
  isActive: boolean;
  gstApplicable: boolean;
  /** Effective value: the SuperAdmin override, else the resource default. */
  carriesOver: boolean;
  /** The terms (months) this add-on is sold for, ascending (all four unless the SuperAdmin limited them). */
  allowedTerms: BillingTermMonths[];
  unitPrices: Partial<Record<BillingCurrency, number>>;
  discounts: IAddOnDiscount[];
}

let cache: { at: number; byResource: Map<AddOnResource, ResolvedAddOn> } | null = null;
const TTL = 30_000;

export function invalidateAddOnPricing(): void { cache = null; }

type Row = {
  isActive?: boolean; gstApplicable?: boolean; carriesOver?: boolean; allowedTerms?: number[]; minQty?: number; maxQty?: number; stepQty?: number;
  unitPrices?: Array<{ currency: BillingCurrency; unitPrice: number }>;
  discounts?: IAddOnDiscount[];
  prices?: Array<{ currency: BillingCurrency; tiers: Array<{ fromQty: number; unitPriceMinor: number }> }>;
};

export function resolveAddOn(def: AddOnDef, row?: Row | null, definedTerms?: readonly number[]): ResolvedAddOn {
  const unitPrices: ResolvedAddOn['unitPrices'] = {};
  for (const p of row?.unitPrices || []) if (p.unitPrice > 0) unitPrices[p.currency] = p.unitPrice;
  // Rows saved before price-per-unit existed: carry their first volume tier over as the price of one.
  if (!Object.keys(unitPrices).length) {
    for (const p of row?.prices || []) {
      const first = [...(p.tiers || [])].sort((a, b) => a.fromQty - b.fromQty)[0];
      if (first?.unitPriceMinor > 0) unitPrices[p.currency] = first.unitPriceMinor / 100 / (def.resource === 'storageBytes' ? 1 : 1000);
    }
  }
  return {
    def,
    // Switched on only if it is also metered (F12): an unmetered allowance is never sold.
    isActive: !!row?.isActive && isMeteredAddOn(def.resource),
    gstApplicable: row?.gstApplicable !== false,
    // Credits always end with the duration bought (a month for "monthly"): the carry-over option was retired.
    carriesOver: false,
    minQty: row?.minQty || def.defaultMin,
    maxQty: row?.maxQty || def.defaultMax,
    stepQty: row?.stepQty || def.defaultStep,
    allowedTerms: termsOrAll(row?.allowedTerms, definedTerms),
    unitPrices,
    discounts: (row?.discounts || []).map((d) => ({ fromQty: d.fromQty, toQty: d.toQty ?? null, percent: d.percent })),
  };
}

export async function getAddOnPricing(force = false): Promise<Map<AddOnResource, ResolvedAddOn>> {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.byResource;
  const [rows, settings] = await Promise.all([AddOnPricing.find({}).lean(), getPricingSettings()]);
  const defined = definedTermsOf(settings);
  const byResource = new Map<AddOnResource, ResolvedAddOn>();
  for (const r of ADDON_RESOURCES) byResource.set(r, resolveAddOn(ADDON_DEFS[r], rows.find((x) => x.resource === r) as Row | undefined, defined));
  cache = { at: Date.now(), byResource };
  return byResource;
}

/** A resource on sale in `currency`: switched on and priced there. Throws a precise BillingError otherwise. */
export async function requireSellable(resource: AddOnResource, currency: BillingCurrency): Promise<ResolvedAddOn & { unitPrice: number }> {
  const r = (await getAddOnPricing()).get(resource);
  if (!r || !r.isActive) throw new BillingError(422, 'ADDON_NOT_AVAILABLE', 'That add-on isn’t on sale right now');
  const unitPrice = r.unitPrices[currency];
  if (!unitPrice) throw new BillingError(422, 'ADDON_PRICE_NOT_SET', `That add-on has no ${currency} price yet`);
  return { ...r, unitPrice };
}
