import { computeLine, computeDocumentTotals, RawLineInput } from '../../../src/utils/quotationMath';

const line = (o: Partial<RawLineInput> = {}): RawLineInput => ({
  quantity: 1,
  unitPrice: 100,
  discountType: 'amount',
  discountValue: 0,
  taxRatePercent: 0,
  ...o,
});

describe('utils/quotationMath — computeLine', () => {
  it('TC-UNIT-QMATH-001 computes a plain line (no discount, no tax)', () => {
    expect(computeLine(line({ quantity: 3, unitPrice: 250 }))).toEqual({
      grossAmount: 750,
      discountAmount: 0,
      taxableAmount: 750,
      taxAmount: 0,
      lineTotal: 750,
    });
  });

  it('TC-UNIT-QMATH-002 applies a percentage discount before tax', () => {
    const r = computeLine(line({ quantity: 2, unitPrice: 1000, discountType: 'percentage', discountValue: 10, taxRatePercent: 18 }));
    expect(r).toEqual({ grossAmount: 2000, discountAmount: 200, taxableAmount: 1800, taxAmount: 324, lineTotal: 2124 });
  });

  it('TC-UNIT-QMATH-003 applies a flat amount discount', () => {
    const r = computeLine(line({ unitPrice: 500, discountValue: 50, taxRatePercent: 5 }));
    expect(r).toEqual({ grossAmount: 500, discountAmount: 50, taxableAmount: 450, taxAmount: 22.5, lineTotal: 472.5 });
  });

  it('TC-UNIT-QMATH-004 caps a flat discount at the gross amount (never negative)', () => {
    const r = computeLine(line({ unitPrice: 100, discountValue: 500, taxRatePercent: 18 }));
    expect(r.discountAmount).toBe(100);
    expect(r.taxableAmount).toBe(0);
    expect(r.lineTotal).toBe(0);
  });

  it('TC-UNIT-QMATH-005 avoids floating point drift (0.1 * 3)', () => {
    const r = computeLine(line({ quantity: 3, unitPrice: 0.1 }));
    expect(r.grossAmount).toBe(0.3);
    expect(r.lineTotal).toBe(0.3);
  });

  it('TC-UNIT-QMATH-006 rounds tax half-up to 2 decimals', () => {
    // 33.33 * 18% = 5.9994 → 6.00
    expect(computeLine(line({ unitPrice: 33.33, taxRatePercent: 18 })).taxAmount).toBe(6);
    // 0.25 * 10% = 0.025 → 0.03 (half-up on paise)
    expect(computeLine(line({ unitPrice: 0.25, taxRatePercent: 10 })).taxAmount).toBe(0.03);
  });

  it('TC-UNIT-QMATH-007 allows 100% discount and 100% tax boundaries', () => {
    expect(computeLine(line({ discountType: 'percentage', discountValue: 100 })).lineTotal).toBe(0);
    expect(computeLine(line({ taxRatePercent: 100 })).lineTotal).toBe(200);
  });

  it.each([
    ['zero quantity', { quantity: 0 }, 'Quantity must be greater than zero'],
    ['negative quantity', { quantity: -1 }, 'Quantity must be greater than zero'],
    ['negative unit price', { unitPrice: -5 }, 'Unit price cannot be negative'],
    ['tax below 0', { taxRatePercent: -1 }, 'Tax rate must be between 0 and 100'],
    ['tax above 100', { taxRatePercent: 101 }, 'Tax rate must be between 0 and 100'],
    ['negative discount', { discountValue: -1 }, 'Discount value cannot be negative'],
    ['percentage over 100', { discountType: 'percentage' as const, discountValue: 101 }, 'Discount percentage cannot exceed 100'],
  ])('TC-UNIT-QMATH-008 rejects %s', (_label, override, message) => {
    expect(() => computeLine(line(override))).toThrow(message);
  });

  it('TC-UNIT-QMATH-009 accepts a zero unit price (free line item)', () => {
    expect(computeLine(line({ unitPrice: 0, taxRatePercent: 18 })).lineTotal).toBe(0);
  });
});

describe('utils/quotationMath — computeDocumentTotals', () => {
  it('TC-UNIT-QMATH-010 sums multiple lines into document totals', () => {
    const lines = [
      computeLine(line({ quantity: 2, unitPrice: 1000, discountType: 'percentage', discountValue: 10, taxRatePercent: 18 })),
      computeLine(line({ unitPrice: 500, discountValue: 50, taxRatePercent: 5 })),
    ];
    expect(computeDocumentTotals(lines)).toEqual({
      subtotal: 2500,
      totalDiscount: 250,
      taxableAmount: 2250,
      totalTax: 346.5,
      grandTotal: 2596.5,
    });
  });

  it('TC-UNIT-QMATH-011 returns zeros for an empty document', () => {
    expect(computeDocumentTotals([])).toEqual({ subtotal: 0, totalDiscount: 0, taxableAmount: 0, totalTax: 0, grandTotal: 0 });
  });

  it('TC-UNIT-QMATH-012 grand total equals taxable + tax with no cent drift over many lines', () => {
    const lines = Array.from({ length: 50 }, () => computeLine(line({ unitPrice: 19.99, taxRatePercent: 18 })));
    const t = computeDocumentTotals(lines);
    expect(Math.round((t.taxableAmount + t.totalTax) * 100)).toBe(Math.round(t.grandTotal * 100));
    expect(t.subtotal).toBe(999.5);
  });
});
