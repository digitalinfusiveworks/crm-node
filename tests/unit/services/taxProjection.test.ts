/**
 * TDS: slab tax with the Section 87A rebate (and marginal relief), monthly projection, one-off and final-settlement modes.
 */
import { annualTaxOnTaxableIncome, projectMonthlyTds, projectOneOffTds, projectFinalSettlementTds } from '../../../src/services/taxProjectionService';
import { defaultTaxSlabTemplates } from '../../../src/services/statutoryCalculationService';

const t = defaultTaxSlabTemplates('2026-2027');
const newSlab = { regime: 'new', cessPercent: 4, ...t.new } as any;
const oldSlab = { regime: 'old', cessPercent: 4, ...t.old } as any;

describe('services/taxProjectionService — FY 2026-27 slabs & Section 87A', () => {
  it('TC-UNIT-TAX-001 new regime: taxable income up to Rs 12 lakh pays nothing (rebate wipes the slab tax)', () => {
    expect(annualTaxOnTaxableIncome(400000, newSlab)).toBe(0);
    expect(annualTaxOnTaxableIncome(925000, newSlab)).toBe(0);
    expect(annualTaxOnTaxableIncome(1200000, newSlab)).toBe(0);
  });

  it('TC-UNIT-TAX-002 marginal relief: just over Rs 12 lakh you never pay more tax than the income above the limit', () => {
    // Slab tax on 12.5L is 67,500, but only the 50,000 above 12L may be taxed -> 50,000 + 4% cess.
    expect(annualTaxOnTaxableIncome(1250000, newSlab)).toBeCloseTo(52000, 2);
    expect(annualTaxOnTaxableIncome(1200001, newSlab)).toBeLessThan(2);
  });

  it('TC-UNIT-TAX-003 well above the limit the normal slabs apply (no rebate)', () => {
    // 15L taxable: 4L@5% + 4L@10% + 3L@15% = 105,000, +4% cess
    expect(annualTaxOnTaxableIncome(1500000, newSlab)).toBeCloseTo(109200, 2);
  });

  it('TC-UNIT-TAX-004 old regime: rebate up to Rs 12,500 for taxable income up to Rs 5 lakh, none above', () => {
    expect(annualTaxOnTaxableIncome(500000, oldSlab)).toBe(0);
    expect(annualTaxOnTaxableIncome(600000, oldSlab)).toBeGreaterThan(0);
    expect(annualTaxOnTaxableIncome(600000, oldSlab)).toBeCloseTo((12500 + 20000) * 1.04, 2);
  });

  it('TC-UNIT-TAX-005 a slab with no rebate fields behaves as before (existing workspaces are unchanged until refreshed)', () => {
    const legacy = { ...newSlab, rebateThreshold: 0, rebateMax: 0, marginalRelief: false };
    expect(annualTaxOnTaxableIncome(925000, legacy)).toBeGreaterThan(0);
  });

  it('TC-UNIT-TAX-006 FY 2024-25 and earlier use the older new-regime table and Rs 7 lakh rebate limit', () => {
    const old24 = defaultTaxSlabTemplates('2024-2025').new;
    expect(old24.rebateThreshold).toBe(700000);
    expect(old24.slabs[1]).toMatchObject({ fromAmount: 300000, toAmount: 700000, ratePercent: 5 });
    expect(t.new.rebateThreshold).toBe(1200000);
  });
});

describe('services/taxProjectionService — monthly projection & special modes', () => {
  const input = (annual: number, over: any = {}) => ({ slab: newSlab, declaration: null, monthlyGross: annual / 12, monthsElapsedInFy: 1, monthsRemainingInFy: 12, ytdTaxableGross: 0, ytdTdsDeducted: 0, ...over });

  it('TC-UNIT-TAX-010 a Rs 10 lakh employee pays no TDS; a Rs 15 lakh employee pays about Rs 8,125 a month', () => {
    expect(projectMonthlyTds(input(1000000)).monthlyTds).toBe(0);
    expect(projectMonthlyTds(input(1275000)).monthlyTds).toBe(0);
    expect(projectMonthlyTds(input(1500000)).monthlyTds).toBe(8125); // (105,000 - nothing) x 1.04 on 14.25L taxable = 97,500 / 12
  });

  it('TC-UNIT-TAX-011 mid-year start: without the pay already earned this FY the projection under-deducts; with it, it is right', () => {
    // Payroll starts in October (month 7, 6 months left) for a Rs 15L earner.
    const without = projectMonthlyTds(input(1500000, { monthsElapsedInFy: 7, monthsRemainingInFy: 6, ytdTaxableGross: 0 })).monthlyTds;
    const withOpening = projectMonthlyTds(input(1500000, { monthsElapsedInFy: 7, monthsRemainingInFy: 6, ytdTaxableGross: 750000 })).monthlyTds;
    expect(without).toBe(0);                 // projects only 6 months of pay -> looks like Rs 7.5L -> no tax
    expect(withOpening).toBeGreaterThan(0);  // projects the real Rs 15L -> tax is spread over the 6 months left
    expect(withOpening).toBe(16250);         // 97,500 / 6
    // TDS already deducted earlier in the year reduces what is left to collect.
    expect(projectMonthlyTds(input(1500000, { monthsElapsedInFy: 7, monthsRemainingInFy: 6, ytdTaxableGross: 750000, ytdTdsDeducted: 48750 })).monthlyTds).toBe(8125);
  });

  it('TC-UNIT-TAX-012 one-off payment: the extra annual tax it causes is collected in full, now', () => {
    const none = projectOneOffTds({ slab: newSlab, declaration: null, baseAnnualGross: 1000000, oneOffAmount: 0 });
    expect(none).toBe(0);
    // Rs 10L salary is tax-free; a Rs 5L bonus lifts taxable income to 14.25L -> 97,500 tax, all of it caused by the bonus.
    expect(projectOneOffTds({ slab: newSlab, declaration: null, baseAnnualGross: 1000000, oneOffAmount: 500000 })).toBe(97500);
    // A small bonus that keeps the person under the rebate limit costs nothing.
    expect(projectOneOffTds({ slab: newSlab, declaration: null, baseAnnualGross: 1000000, oneOffAmount: 50000 })).toBe(0);
  });

  it('TC-UNIT-TAX-013 Full & Final: true-up to tax on income actually earned, minus TDS already deducted; no future months', () => {
    expect(projectFinalSettlementTds({ slab: newSlab, declaration: null, ytdTaxableGross: 1000000, thisRunTaxableGross: 100000, ytdTdsDeducted: 0 })).toBe(0);
    // Earned 15L by exit, 40,000 already deducted -> collect the balance 57,500 now.
    expect(projectFinalSettlementTds({ slab: newSlab, declaration: null, ytdTaxableGross: 1400000, thisRunTaxableGross: 100000, ytdTdsDeducted: 40000 })).toBe(57500);
    // Over-deducted earlier: never negative.
    expect(projectFinalSettlementTds({ slab: newSlab, declaration: null, ytdTaxableGross: 500000, thisRunTaxableGross: 50000, ytdTdsDeducted: 20000 })).toBe(0);
  });
});
