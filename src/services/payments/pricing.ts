/**
 * Price quotes (BILLING_V3_PRICING.md §4). Pure functions, no DB —
 * unit-tested in tests/billing.test.ts and tests/pricingV3.test.ts.
 *
 *   monthlySubtotal = seats × seatPrice + Σ module.monthly + tier.monthly
 *                     (GST-exclusive; the Base tier is 0)
 *   termMonths      = 1 (monthly) | 12 | 24 | 36 (prepaid)
 *   gross           = monthlySubtotal × termMonths
 *   discount        = coupon(gross)                          (one coupon, on the total, once)
 *   taxable         = gross − discount
 *   GST             = 18% of taxable when GST applies (Indian buyer — see
 *                     gstApplies) · 0 for an export of services
 *   total           = taxable + GST
 *
 * For MONTHLY the coupon discounts one charge (the first paid month), so the
 * quote returns both that first charge and the regular monthly charge.
 *
 * The browser never sends a price — callers pass catalogue prices read from
 * the database.
 */
import type { BillingCurrency } from '../../config/plans';
import { taxOnTaxable, isIndia } from './tax';

/**
 * One priced item. `monthlyMinor` is what the customer pays per month (after the
 * SuperAdmin's offer discounts); `listMonthlyMinor` is the price before them, kept
 * only to show "was ₹499, now ₹299". Absent = no discount.
 */
export interface PricedItem { key: string; monthlyMinor: number; version?: number; listMonthlyMinor?: number }

/** The discount, as a whole percent of the list price (0 when there is none). */
export function offPercentOf(listMinor: number, offerMinor: number): number {
  if (!(listMinor > 0) || offerMinor >= listMinor) return 0;
  return Math.round(((listMinor - offerMinor) / listMinor) * 100);
}

/**
 * The offer price of a list price: the item's own discount, then the billing term's
 * discount, rounded once. Pure — the single place offer prices are worked out.
 */
export function offerPrice(listMinor: number, itemPercent: number, termPercent: number): number {
  const i = Math.min(95, Math.max(0, Number(itemPercent) || 0));
  const t = Math.min(95, Math.max(0, Number(termPercent) || 0));
  return Math.max(0, Math.round(listMinor * (1 - i / 100) * (1 - t / 100)));
}

/**
 * Whether 18% GST is charged: an Indian buyer pays it whatever the currency;
 * a buyer outside India is an export of services (0%). When the country is
 * not known yet (anonymous calculator), INR is assumed to be Indian.
 */
export function gstApplies(currency: BillingCurrency, country?: string | null): boolean {
  if (country) return isIndia(country);
  return currency === 'INR';
}

/** `true`/`false` = GST applies or not; a currency = the v2 rule (INR → GST). */
export type TaxBasis = boolean | BillingCurrency;
const gstOn = (basis: TaxBasis): boolean => (typeof basis === 'boolean' ? basis : basis === 'INR');

/** Whether a stored snapshot was priced with GST (v2 snapshots have no flag: INR = GST). */
export function snapshotGst(snap: { gst?: boolean; currency: string } | null | undefined): boolean {
  if (!snap) return false;
  return typeof snap.gst === 'boolean' ? snap.gst : snap.currency === 'INR';
}

export interface SeatPricing { count: number; unitMinor: number; version?: number; listUnitMinor?: number }

export interface CouponTerms {
  code: string;
  type: 'percent' | 'fixed';
  value: number;               // percent, or minor units
  /** F13: never take more than this off one purchase. null / absent = no cap. */
  maxDiscountMinor?: number | null;
}

export interface QuoteInput {
  currency: BillingCurrency;
  /** Absent only on v2 / legacy snapshots (no seat block). */
  seats?: SeatPricing | null;
  tier: { code: string; monthlyMinor: number; version?: number; listMonthlyMinor?: number };
  modules: PricedItem[];
  termMonths: number;          // 1 = monthly recurring
  coupon?: CouponTerms | null;
  /** F17: the most the offer discounts AND the coupon may take off the LIST price together, whole percent. Absent = no cap. */
  maxCombinedDiscountPercent?: number | null;
  /** GST applies? Defaults to the v2 rule (INR). */
  gst?: boolean;
  pricingVersion?: string;
}

/** One row of the itemised breakdown (calculator, checkout, invoice). */
export interface QuoteLine {
  type: 'SEAT' | 'MODULE' | 'TIER' | 'DISCOUNT' | 'TAX';
  key: string;                 // 'seat', module key, tier code, coupon code, 'gst'
  label: string;
  quantity: number;
  unitMinor: number;           // per unit per month (SEAT / MODULE / TIER); the amount for DISCOUNT / TAX
  monthlyMinor: number;        // per month (0 for DISCOUNT / TAX)
  amountMinor: number;         // for the whole term; negative for DISCOUNT
  /** Before the offer discount: the whole-term amount, and the whole percent off. Only when a discount applies. */
  listAmountMinor?: number;
  offPercent?: number;
}

export interface Amounts { taxableMinor: number; taxMinor: number; totalMinor: number }

export interface Quote {
  currency: BillingCurrency;
  seats?: number;
  seatPriceMinor?: number;     // per seat per month
  seatVersion?: number;
  seatsMonthlyMinor?: number;  // seats × seat price
  tierCode: string;
  tierMonthlyMinor: number;
  tierListMonthlyMinor?: number;
  tierVersion?: number;
  seatListPriceMinor?: number;
  modules: PricedItem[];
  monthlyMinor: number;
  /** Per month before the offer discounts (seats + modules + tier at list price). */
  listMonthlyMinor: number;
  termMonths: number;
  /** monthly × term after offer discounts. */
  grossMinor: number;
  /** list monthly × term — what it would cost with no offer. */
  listGrossMinor: number;
  /** listGross − gross: what the offer discounts save (a coupon is on top of this). */
  offerSavingsMinor: number;
  /** Whole percent the offer discounts take off the list price. */
  offPercent: number;
  couponCode?: string;
  discountMinor: number;
  taxableMinor: number;
  taxMinor: number;
  totalMinor: number;
  /** The regular monthly charge without any coupon (monthly only). */
  recurring?: Amounts;
  gst: boolean;
  pricingVersion?: string;
}

/** Smallest charge a gateway accepts (₹1 / $1). */
export const MIN_CHARGE_MINOR = 100;

export function taxFor(taxableMinor: number, basis: TaxBasis): Amounts {
  // Total GST is 18% whether the invoice later splits it CGST+SGST or IGST.
  const t = taxOnTaxable(taxableMinor, gstOn(basis) ? 'inter' : 'export');
  return { taxableMinor: t.taxableMinor, taxMinor: t.taxMinor, totalMinor: t.totalMinor };
}

/**
 * F17: item × term × coupon stacking has a ceiling. The coupon may only take what is left of `maxPercent` of the LIST price
 * after the offer discounts (item and term) already took theirs. No cap (null / undefined / 100 or more) leaves the coupon alone.
 */
export function capByCombinedDiscount(couponMinor: number, listGrossMinor: number, offerSavingsMinor: number, maxPercent?: number | null): number {
  if (maxPercent === null || maxPercent === undefined || !Number.isFinite(Number(maxPercent)) || Number(maxPercent) >= 100) return couponMinor;
  const room = Math.max(0, Math.floor((listGrossMinor * Math.max(0, Number(maxPercent))) / 100) - offerSavingsMinor);
  return Math.max(0, Math.min(couponMinor, room));
}

/** Discount a coupon gives on `grossMinor`. Never more than the gross. */
export function couponDiscount(grossMinor: number, coupon?: CouponTerms | null): number {
  if (!coupon || grossMinor <= 0) return 0;
  const raw = coupon.type === 'percent'
    ? Math.round((grossMinor * Math.min(100, Math.max(0, coupon.value))) / 100)
    : Math.round(coupon.value);
  const cap = Number(coupon.maxDiscountMinor);
  const capped = Number.isFinite(cap) && cap > 0 ? Math.min(raw, Math.round(cap)) : raw;
  return Math.max(0, Math.min(grossMinor, capped));
}

export function buildQuote(input: QuoteInput): Quote {
  if (!Number.isInteger(input.termMonths) || input.termMonths < 1) throw new Error('termMonths must be a positive integer');
  const gst = input.gst ?? input.currency === 'INR';
  const seatCount = input.seats ? Math.round(input.seats.count) : 0;
  const seatsMonthlyMinor = input.seats ? seatCount * Math.round(input.seats.unitMinor) : 0;
  const seatsListMonthly = input.seats ? seatCount * Math.round(input.seats.listUnitMinor ?? input.seats.unitMinor) : 0;
  const tierList = Math.round(input.tier.listMonthlyMinor ?? input.tier.monthlyMinor);
  const monthlyMinor = seatsMonthlyMinor + Math.round(input.tier.monthlyMinor) + input.modules.reduce((s, m) => s + Math.round(m.monthlyMinor), 0);
  const listMonthlyMinor = seatsListMonthly + tierList + input.modules.reduce((s, m) => s + Math.round(m.listMonthlyMinor ?? m.monthlyMinor), 0);
  const grossMinor = monthlyMinor * input.termMonths;
  const listGrossMinor = Math.max(grossMinor, listMonthlyMinor * input.termMonths);
  const discountMinor = capByCombinedDiscount(couponDiscount(grossMinor, input.coupon), listGrossMinor, listGrossMinor - grossMinor, input.maxCombinedDiscountPercent);
  const amounts = taxFor(grossMinor - discountMinor, gst);
  return {
    currency: input.currency,
    ...(input.seats ? { seats: seatCount, seatPriceMinor: Math.round(input.seats.unitMinor), seatListPriceMinor: Math.round(input.seats.listUnitMinor ?? input.seats.unitMinor), seatVersion: input.seats.version, seatsMonthlyMinor } : {}),
    tierCode: input.tier.code,
    tierMonthlyMinor: Math.round(input.tier.monthlyMinor),
    tierListMonthlyMinor: tierList,
    tierVersion: input.tier.version,
    modules: input.modules.map((m) => ({ key: m.key, monthlyMinor: Math.round(m.monthlyMinor), listMonthlyMinor: Math.round(m.listMonthlyMinor ?? m.monthlyMinor), version: m.version })),
    monthlyMinor,
    listMonthlyMinor: Math.max(monthlyMinor, listMonthlyMinor),
    termMonths: input.termMonths,
    grossMinor,
    listGrossMinor,
    offerSavingsMinor: listGrossMinor - grossMinor,
    offPercent: offPercentOf(listGrossMinor, grossMinor),
    couponCode: discountMinor > 0 ? input.coupon?.code : undefined,
    discountMinor,
    ...amounts,
    recurring: input.termMonths === 1 ? taxFor(monthlyMinor, gst) : undefined,
    gst,
    pricingVersion: input.pricingVersion,
  };
}

/** `listAmountMinor` / `offPercent` for a line, only when an offer discount applies. */
function offerOf(listAmountMinor: number, amountMinor: number): { listAmountMinor?: number; offPercent?: number } {
  return listAmountMinor > amountMinor ? { listAmountMinor, offPercent: offPercentOf(listAmountMinor, amountMinor) } : {};
}

/**
 * The itemised breakdown of a quote: SEAT, one MODULE per module, TIER (only
 * when it adds a price — Base is ₹0 and is listed with 0), DISCOUNT, TAX.
 * SEAT + MODULE + TIER − DISCOUNT = taxable; + TAX = total. Pure.
 */
export function quoteLines(
  q: Pick<Quote, 'seats' | 'seatPriceMinor' | 'tierCode' | 'tierMonthlyMinor' | 'modules' | 'termMonths' | 'couponCode' | 'discountMinor' | 'taxMinor' | 'gst'> & Partial<Pick<Quote, 'seatListPriceMinor' | 'tierListMonthlyMinor'>>,
  labels: { seat?: string; modules?: Record<string, string>; tier?: string; tax?: string } = {},
): QuoteLine[] {
  const t = q.termMonths;
  const lines: QuoteLine[] = [];
  if (q.seats) {
    const unit = q.seatPriceMinor || 0;
    const list = q.seatListPriceMinor ?? unit;
    lines.push({ type: 'SEAT', key: 'seat', label: labels.seat || `Seats × ${q.seats}`, quantity: q.seats, unitMinor: unit, monthlyMinor: unit * q.seats, amountMinor: unit * q.seats * t, ...offerOf(list * q.seats * t, unit * q.seats * t) });
  }
  for (const m of q.modules) {
    lines.push({ type: 'MODULE', key: m.key, label: labels.modules?.[m.key] || m.key, quantity: 1, unitMinor: m.monthlyMinor, monthlyMinor: m.monthlyMinor, amountMinor: m.monthlyMinor * t, ...offerOf((m.listMonthlyMinor ?? m.monthlyMinor) * t, m.monthlyMinor * t) });
  }
  lines.push({ type: 'TIER', key: q.tierCode, label: labels.tier || q.tierCode, quantity: 1, unitMinor: q.tierMonthlyMinor, monthlyMinor: q.tierMonthlyMinor, amountMinor: q.tierMonthlyMinor * t, ...offerOf((q.tierListMonthlyMinor ?? q.tierMonthlyMinor) * t, q.tierMonthlyMinor * t) });
  if (q.discountMinor > 0) {
    lines.push({ type: 'DISCOUNT', key: q.couponCode || 'coupon', label: `Coupon ${q.couponCode || ''}`.trim(), quantity: 1, unitMinor: q.discountMinor, monthlyMinor: 0, amountMinor: -q.discountMinor });
  }
  lines.push({ type: 'TAX', key: 'gst', label: labels.tax || (q.gst ? 'Tax @ 18%' : 'Tax (export of services) @ 0%'), quantity: 1, unitMinor: q.taxMinor, monthlyMinor: 0, amountMinor: q.taxMinor });
  return lines;
}

/** Monthly and every prepaid term side by side, for the calculator's term picker (no coupon). Pure. */
export function termComparison(input: Omit<QuoteInput, 'termMonths' | 'coupon'>, terms: readonly number[] = [1, 12, 24, 36]) {
  return terms.map((termMonths) => {
    const q = buildQuote({ ...input, termMonths, coupon: null });
    return {
      termMonths, billingType: termMonths === 1 ? 'recurring' as const : 'prepaid' as const,
      monthlyMinor: q.monthlyMinor, grossMinor: q.grossMinor, listGrossMinor: q.listGrossMinor, offPercent: q.offPercent, taxMinor: q.taxMinor, totalMinor: q.totalMinor,
    };
  });
}

/**
 * The amount of one monthly charge our engine raises: the snapshot's monthly
 * subtotal, minus the one-time coupon if it hasn't been used yet.
 */
export function monthlyChargeFor(monthlyMinor: number, basis: TaxBasis, pendingDiscountMinor = 0): Amounts & { discountMinor: number } {
  const discountMinor = Math.max(0, Math.min(monthlyMinor, Math.round(pendingDiscountMinor)));
  return { ...taxFor(monthlyMinor - discountMinor, basis), discountMinor };
}

/**
 * Invoice lines for one paid period of a snapshot: seats, each module, the
 * tier (if it costs anything), less the coupon. They add up to the taxable
 * amount, or null if they wouldn't (the caller falls back to one line). Pure.
 */
export function invoiceLinesFor(
  snap: { seats?: number; seatPriceMinor?: number; seatBlocks?: { count: number; unitMinor: number }[] | null; modules: PricedItem[]; tierCode: string; tierMonthlyMinor: number; couponCode?: string },
  opts: { termMonths: number; discountMinor: number; taxableMinor: number; moduleNames?: Record<string, string>; tierName?: string; prefix?: string },
): { description: string; amountMinor: number }[] | null {
  const t = opts.termMonths;
  const per = t === 1 ? 'month' : `${t} months`;
  const pre = opts.prefix ? `${opts.prefix} — ` : '';
  const out: { description: string; amountMinor: number }[] = [];
  if (snap.seatBlocks && snap.seatBlocks.length > 1) {
    for (const b of snap.seatBlocks) out.push({ description: `${pre}Seats × ${b.count} at ${(b.unitMinor / 100).toFixed(2)} each (${per})`, amountMinor: b.count * b.unitMinor * t });
  } else if (snap.seats && snap.seatPriceMinor !== undefined) out.push({ description: `${pre}Seats × ${snap.seats} (${per})`, amountMinor: snap.seats * snap.seatPriceMinor * t });
  for (const m of snap.modules) out.push({ description: `${pre}${opts.moduleNames?.[m.key] || m.key} module (${per})`, amountMinor: m.monthlyMinor * t });
  if (snap.tierMonthlyMinor > 0) out.push({ description: `${pre}${opts.tierName || snap.tierCode} usage tier (${per})`, amountMinor: snap.tierMonthlyMinor * t });
  if (opts.discountMinor > 0) out.push({ description: `Less: coupon ${snap.couponCode || ''}`.trim(), amountMinor: -opts.discountMinor });
  const sum = out.reduce((s, l) => s + l.amountMinor, 0);
  return out.length && sum === opts.taxableMinor ? out : null;
}

/** Mandate ceiling: `multiplier` × the monthly total, rounded up to a whole rupee / dollar. */
export function mandateCeiling(monthlyTotalMinor: number, multiplier: number): number {
  return Math.ceil((monthlyTotalMinor * multiplier) / 100) * 100;
}

/**
 * Prorated charge for raising the monthly subtotal part-way through a paid
 * period (module added / higher tier). GST-exclusive; 0 if not an increase.
 * For prepaid the "period" is the whole term, so the same formula covers it:
 * (new − old) × termMonths × remaining fraction.
 */
export function proratedIncrease(oldMonthlyMinor: number, newMonthlyMinor: number, termMonths: number, remainingFraction: number): number {
  const diff = newMonthlyMinor - oldMonthlyMinor;
  if (diff <= 0) return 0;
  const f = Math.min(1, Math.max(0, remainingFraction));
  return Math.round(diff * termMonths * f);
}
