/**
 * GST for KeywordsFly's own SaaS invoices. Pure functions, no DB.
 *
 *   buyer in the seller's state  → intra-state: CGST 9% + SGST 9%
 *   buyer elsewhere in India     → inter-state: IGST 18%
 *   buyer outside India          → export of services, zero-rated under LUT
 *
 * Total GST is the same 18% for intra and inter, so ONE gateway plan per INR
 * price (at price × 1.18) is correct for every Indian buyer; only the split
 * printed on the invoice differs.
 *
 * Confirm treatment with the CA before go-live.
 */
import { GST_RATE_PERCENT } from '../../config/payments';
import { normaliseCountry } from '../../utils/countries';
import { codeForName } from '../../utils/gstStates';

export type SupplyType = 'intra' | 'inter' | 'export';

export interface TaxBreakup {
  supplyType: SupplyType;
  taxableMinor: number;
  cgstRate: number; cgstMinor: number;
  sgstRate: number; sgstMinor: number;
  igstRate: number; igstMinor: number;
  taxMinor: number;
  totalMinor: number;
}

/** India = the ISO code IN, or any name / alias that resolves to it ("Republic of India", "Bharat" …). Other text, typos included, is NOT India. */
export function isIndia(country?: string | null): boolean {
  return normaliseCountry(country)?.code === 'IN';
}

/** GSTIN = 2-digit state code + PAN + 3 chars. Returns the state code or null if malformed. */
export function gstinStateCode(gstin?: string | null): string | null {
  if (!gstin) return null;
  const g = gstin.trim().toUpperCase();
  return /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g) ? g.slice(0, 2) : null;
}

export function isValidGstin(gstin?: string | null): boolean {
  return gstinStateCode(gstin) !== null;
}

export function supplyTypeFor(sellerStateCode: string | undefined, buyer: { country?: string; state?: string; stateCode?: string; gstin?: string }): SupplyType {
  if (!isIndia(buyer.country)) return 'export';
  // GSTIN first, then the stored code, then the state NAME — a buyer without a GSTIN in the seller's own state is intra-state (F08).
  const buyerState = gstinStateCode(buyer.gstin) || (buyer.stateCode ? buyer.stateCode.padStart(2, '0') : '') || codeForName(buyer.state) || '';
  if (sellerStateCode && buyerState && buyerState === sellerStateCode.padStart(2, '0')) return 'intra';
  return 'inter';
}

/** Tax on a GST-exclusive amount. */
export function taxOnTaxable(taxableMinor: number, supplyType: SupplyType, ratePercent = GST_RATE_PERCENT): TaxBreakup {
  const taxable = Math.round(taxableMinor);
  if (supplyType === 'export') {
    return { supplyType, taxableMinor: taxable, cgstRate: 0, cgstMinor: 0, sgstRate: 0, sgstMinor: 0, igstRate: 0, igstMinor: 0, taxMinor: 0, totalMinor: taxable };
  }
  const tax = Math.round((taxable * ratePercent) / 100);
  if (supplyType === 'inter') {
    return { supplyType, taxableMinor: taxable, cgstRate: 0, cgstMinor: 0, sgstRate: 0, sgstMinor: 0, igstRate: ratePercent, igstMinor: tax, taxMinor: tax, totalMinor: taxable + tax };
  }
  const half = Math.floor(tax / 2);
  return {
    supplyType, taxableMinor: taxable,
    cgstRate: ratePercent / 2, cgstMinor: half,
    sgstRate: ratePercent / 2, sgstMinor: tax - half,
    igstRate: 0, igstMinor: 0,
    taxMinor: tax, totalMinor: taxable + tax,
  };
}

/** True when a stored payment / invoice carries any GST at all. */
export function hasGst(t: { cgstMinor?: number; sgstMinor?: number; igstMinor?: number }): boolean {
  return (t.cgstMinor || 0) + (t.sgstMinor || 0) + (t.igstMinor || 0) > 0;
}

/**
 * Split an amount the customer actually paid, honouring whether GST was charged on it.
 * A GST-excluded sale (an add-on the SuperAdmin left un-ticked for GST) keeps its domestic
 * supply type (intra / inter) but carries NO tax: the whole amount is the taxable value.
 * Without this, a refund on such a sale would "find" 18% GST inside an amount that never had any.
 */
export function splitPaid(grossMinor: number, supplyType: SupplyType, gstCharged: boolean): TaxBreakup {
  if (gstCharged) return splitGross(grossMinor, supplyType);
  return { ...taxOnTaxable(grossMinor, 'export'), supplyType };
}

/** Split a GST-inclusive amount the gateway actually charged. */
export function splitGross(grossMinor: number, supplyType: SupplyType, ratePercent = GST_RATE_PERCENT): TaxBreakup {
  const gross = Math.round(grossMinor);
  if (supplyType === 'export') return taxOnTaxable(gross, 'export');
  const taxable = Math.round((gross * 100) / (100 + ratePercent));
  const tax = gross - taxable;
  if (supplyType === 'inter') {
    return { supplyType, taxableMinor: taxable, cgstRate: 0, cgstMinor: 0, sgstRate: 0, sgstMinor: 0, igstRate: ratePercent, igstMinor: tax, taxMinor: tax, totalMinor: gross };
  }
  const half = Math.floor(tax / 2);
  return {
    supplyType, taxableMinor: taxable,
    cgstRate: ratePercent / 2, cgstMinor: half,
    sgstRate: ratePercent / 2, sgstMinor: tax - half,
    igstRate: 0, igstMinor: 0,
    taxMinor: tax, totalMinor: gross,
  };
}

/** What a gateway plan should charge per period for a GST-exclusive price. */
export function gatewayChargeFor(priceMinor: number, currency: string): number {
  return currency === 'INR' ? taxOnTaxable(priceMinor, 'inter').totalMinor : Math.round(priceMinor);
}

/** Indian financial year label for a date: Apr–Mar, e.g. 2026-10-10 → "2026-27". */
export function financialYear(d: Date): string {
  // Use IST so an invoice issued at 00:30 IST on 1 April lands in the new FY.
  const ist = new Date(d.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** "2026-27" → "26-27" (keeps invoice numbers within GST's 16-character limit). */
export function shortFy(fy: string): string {
  const [a, b] = fy.split('-');
  return `${a.slice(-2)}-${b}`;
}

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function twoDigits(n: number): string {
  if (n < 20) return ONES[n];
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? ' ' + ONES[n % 10] : ''}`;
}

function threeDigits(n: number): string {
  const h = Math.floor(n / 100), r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? twoDigits(r) : ''].filter(Boolean).join(' ');
}

/** Indian numbering (crore / lakh / thousand), e.g. 2948800 paise → "Twenty Nine Thousand Four Hundred Eighty Eight Rupees Only". */
export function amountInWords(amountMinor: number, currency: string): string {
  const major = Math.floor(Math.round(amountMinor) / 100);
  const minor = Math.round(amountMinor) % 100;
  const parts: string[] = [];
  let n = major;
  if (currency === 'INR') {
    const crore = Math.floor(n / 10_000_000); n %= 10_000_000;
    const lakh = Math.floor(n / 100_000); n %= 100_000;
    const thousand = Math.floor(n / 1000); n %= 1000;
    if (crore) parts.push(`${threeDigits(crore)} Crore`);
    if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
    if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
    if (n) parts.push(threeDigits(n));
  } else {
    const million = Math.floor(n / 1_000_000); n %= 1_000_000;
    const thousand = Math.floor(n / 1000); n %= 1000;
    if (million) parts.push(`${threeDigits(million)} Million`);
    if (thousand) parts.push(`${threeDigits(thousand)} Thousand`);
    if (n) parts.push(threeDigits(n));
  }
  const unit = currency === 'INR' ? ['Rupees', 'Paise'] : ['Dollars', 'Cents'];
  const words = parts.length ? parts.join(' ') : 'Zero';
  return minor ? `${words} ${unit[0]} and ${twoDigits(minor)} ${unit[1]} Only` : `${words} ${unit[0]} Only`;
}
