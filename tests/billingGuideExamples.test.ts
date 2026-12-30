/**
 * Extra worked examples for the fault fixes (combined cap, coupon cap, offers) on a second sample catalogue (F17). The examples printed in
 * BILLING_GUIDE.md itself are tested in billingOldGuideExamples.test.ts. If a price rule changes, this fails until the guide is
 * updated too — the guide and the code cannot drift apart silently. All amounts are minor units (paise).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuoteAt } from '../src/services/payments/catalogService';

const ctx = (maxCombinedDiscountPercent = 100): any => ({
  currency: 'INR', gst: true, pricingVersion: 'guide',
  seat: { listUnitMinor: 50_000, percent: 0 },                       // ₹500 per seat per month
  tier: { code: 'growth', listMonthlyMinor: 200_000, percent: 0 },   // ₹2,000 usage tier
  modules: [{ key: 'crm', listMonthlyMinor: 100_000, percent: 10 }, { key: 'hrms', listMonthlyMinor: 80_000, percent: 0 }], // CRM has a 10% item offer
  settings: { termOffers: [{ termMonths: 1, discountPercent: 0 }, { termMonths: 12, discountPercent: 15 }, { termMonths: 24, discountPercent: 20 }, { termMonths: 36, discountPercent: 25 }], maxCombinedDiscountPercent },
});

test('Guide example A: monthly, 10 seats — ₹8,700 + 18% GST = ₹10,266', () => {
  const q = buildQuoteAt(ctx(), 10, 1, null);
  assert.equal(q.monthlyMinor, 870_000);
  assert.deepEqual(q.recurring, { taxableMinor: 870_000, taxMinor: 156_600, totalMinor: 1_026_600 });
});

test('Guide example B: prepaid 12 months — item offer, then the 15% term offer, no coupon', () => {
  const q = buildQuoteAt(ctx(), 10, 12, null);
  assert.equal(q.monthlyMinor, 739_500);
  assert.equal(q.listGrossMinor, 10_560_000);
  assert.equal(q.grossMinor, 8_874_000);
  assert.equal(q.offerSavingsMinor, 1_686_000);
  assert.equal(q.totalMinor, 10_471_320);
});

test('Guide example C: the same purchase with a 20% coupon — the coupon comes off before GST', () => {
  const q = buildQuoteAt(ctx(), 10, 12, { code: 'SAVE20', type: 'percent', value: 20 });
  assert.equal(q.discountMinor, 1_774_800);
  assert.equal(q.taxableMinor, 7_099_200);
  assert.equal(q.taxMinor, 1_277_856);
  assert.equal(q.totalMinor, 8_377_056);
});

test('Guide example D: a maximum discount of ₹1,000 caps the same coupon (F13)', () => {
  const q = buildQuoteAt(ctx(), 10, 12, { code: 'SAVE20', type: 'percent', value: 20, maxDiscountMinor: 100_000 });
  assert.equal(q.discountMinor, 100_000);
  assert.equal(q.totalMinor, 10_353_320);
});

test('Guide example E: with the combined cap at 30% of list price, the offers already used 16%, so the coupon gets the rest (F17)', () => {
  const q = buildQuoteAt(ctx(30), 10, 12, { code: 'SAVE20', type: 'percent', value: 20 });
  assert.equal(q.discountMinor, 1_482_000, '30% of ₹1,05,600 list = ₹31,680, less ₹16,860 of offers = ₹14,820');
  assert.equal(q.totalMinor, 8_722_560);
  assert.ok((q.offerSavingsMinor + q.discountMinor) / q.listGrossMinor <= 0.3 + 1e-9, 'combined discount never passes the cap');
});

test('Guide: a cap of 100 (the default) leaves the coupon alone', () => {
  assert.equal(buildQuoteAt(ctx(100), 10, 12, { code: 'S', type: 'percent', value: 20 }).discountMinor, 1_774_800);
});
