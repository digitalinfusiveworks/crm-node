/**
 * Shared calculation engine for Quotation and Invoice line items (spec §11
 * "Use the same calculation principles as quotations").
 *
 * Pure functions only — no DB access, no mongoose types — so both
 * controllers/quotations.ts and controllers/invoices.ts can import this
 * without a circular dependency, and it's trivial to unit test.
 *
 * All money math is done in integer paise/cents internally to avoid float
 * rounding drift (spec §29 "Tax/discount rounding, Currency precision"),
 * then converted back to a 2-decimal rupee/major-unit number at the end of
 * each line. Round-half-up, applied per line — matches how tax authorities
 * (and most invoicing software) expect line-level rounding rather than
 * rounding only the grand total.
 */

export type DiscountType = 'percentage' | 'amount';

export interface RawLineInput {
  quantity: number;
  unitPrice: number;
  discountType: DiscountType;
  discountValue: number;
  taxRatePercent: number;
}

export interface ComputedLine {
  grossAmount: number;
  discountAmount: number;
  taxableAmount: number;
  taxAmount: number;
  lineTotal: number;
}

const PAISE = 100;

function toPaise(rupees: number): number {
  return Math.round(rupees * PAISE);
}

function toRupees(paise: number): number {
  return Math.round(paise) / PAISE;
}

/**
 * Computes one line item's amounts server-side. Never trust
 * grossAmount/discountAmount/taxAmount/lineTotal sent from the client —
 * only quantity, unitPrice, discountType, discountValue, taxRatePercent are
 * inputs; everything else here is derived (spec §17 "Do not rely only on
 * frontend calculations. Recalculate and validate totals on the backend.")
 */
export function computeLine(input: RawLineInput): ComputedLine {
  const { quantity, unitPrice, discountType, discountValue, taxRatePercent } = input;

  if (quantity <= 0) throw new Error('Quantity must be greater than zero');
  if (unitPrice < 0) throw new Error('Unit price cannot be negative');
  if (taxRatePercent < 0 || taxRatePercent > 100) throw new Error('Tax rate must be between 0 and 100');
  if (discountValue < 0) throw new Error('Discount value cannot be negative');

  const grossP = toPaise(quantity * unitPrice);

  let discountP: number;
  if (discountType === 'percentage') {
    if (discountValue > 100) throw new Error('Discount percentage cannot exceed 100');
    discountP = Math.round((grossP * discountValue) / 100);
  } else {
    discountP = toPaise(discountValue);
    if (discountP > grossP) discountP = grossP; // never let a flat discount flip a line negative
  }

  const taxableP = grossP - discountP;
  const taxP = Math.round((taxableP * taxRatePercent) / 100);
  const totalP = taxableP + taxP;

  return {
    grossAmount: toRupees(grossP),
    discountAmount: toRupees(discountP),
    taxableAmount: toRupees(taxableP),
    taxAmount: toRupees(taxP),
    lineTotal: toRupees(totalP),
  };
}

export interface DocumentTotals {
  subtotal: number;
  totalDiscount: number;
  taxableAmount: number;
  totalTax: number;
  grandTotal: number;
}

/** Sums already-computed lines into document-level totals (spec §11). */
export function computeDocumentTotals(lines: ComputedLine[]): DocumentTotals {
  const sumP = (pick: (l: ComputedLine) => number) =>
    lines.reduce((acc, l) => acc + toPaise(pick(l)), 0);

  const subtotalP = sumP((l) => l.grossAmount);
  const discountP = sumP((l) => l.discountAmount);
  const taxableP = sumP((l) => l.taxableAmount);
  const taxP = sumP((l) => l.taxAmount);
  const grandP = taxableP + taxP;

  return {
    subtotal: toRupees(subtotalP),
    totalDiscount: toRupees(discountP),
    taxableAmount: toRupees(taxableP),
    totalTax: toRupees(taxP),
    grandTotal: toRupees(grandP),
  };
}