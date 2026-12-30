/**
 * The worked examples in BILLING_GUIDE.md (sections 5, 7 and 12), run as tests (F17). Sample prices from guide section 2.3.
 * Amounts are minor units (paise). If a price rule changes, this fails until the guide is updated too.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuoteAt } from '../src/services/payments/catalogService';
import { addOnPrice } from '../src/services/payments/addOnPricing';

const TERMS = [{ termMonths: 1, discountPercent: 0 }, { termMonths: 12, discountPercent: 10 }, { termMonths: 24, discountPercent: 15 }, { termMonths: 36, discountPercent: 20 }];
const ctx = (over: any = {}, cap = 100): any => ({
  currency: 'INR', gst: true, pricingVersion: 'guide',
  seat: { listUnitMinor: 49_900, percent: 0 },
  tier: { code: 'growth', listMonthlyMinor: 499_900, percent: 0 },
  modules: [{ key: 'crm', listMonthlyMinor: 99_900, percent: 0 }, { key: 'hrms', listMonthlyMinor: 149_900, percent: 0 }],
  settings: { termOffers: TERMS, maxCombinedDiscountPercent: cap },
  ...over,
});

test('Guide example C: prepaid 12 months, Growth, SAVE10 → ₹1,14,604.24', () => {
  const q = buildQuoteAt(ctx(), 5, 12, { code: 'SAVE10', type: 'percent', value: 10 });
  assert.equal(q.grossMinor, 10_791_360);
  assert.equal(q.discountMinor, 1_079_136);
  assert.equal(q.taxableMinor, 9_712_224);
  assert.equal(q.taxMinor, 1_748_200);
  assert.equal(q.totalMinor, 11_460_424);
  assert.equal(q.offerSavingsMinor, 1_199_040);
});

test('Guide example D: every term, no coupon', () => {
  const rows: Array<[number, number, number, number]> = [[1, 999_200, 999_200, 1_179_056], [12, 899_280, 10_791_360, 12_733_805], [24, 849_320, 20_383_680, 24_052_742], [36, 799_360, 28_776_960, 33_956_813]];
  for (const [term, monthly, gross, total] of rows) {
    const q = buildQuoteAt(ctx(), 5, term, null);
    assert.deepEqual([q.monthlyMinor, q.grossMinor, q.totalMinor], [monthly, gross, total], `term ${term}`);
  }
});

test('Guide example E: ₹5,000 fixed coupon on 36 months → ₹3,33,668.13', () => {
  const q = buildQuoteAt(ctx(), 5, 36, { code: 'FLAT5000', type: 'fixed', value: 500_000 });
  assert.deepEqual([q.taxableMinor, q.taxMinor, q.totalMinor], [28_276_960, 5_089_853, 33_366_813]);
});

test('Guide example F: item discount stacked with the term discount → ₹24,176.64', () => {
  const q = buildQuoteAt(ctx({ tier: { code: 'base', listMonthlyMinor: 0, percent: 0 }, modules: [{ key: 'crm', listMonthlyMinor: 99_900, percent: 10 }] }), 2, 12, null);
  assert.deepEqual([q.monthlyMinor, q.listMonthlyMinor, q.grossMinor, q.taxMinor, q.totalMinor], [170_739, 199_700, 2_048_868, 368_796, 2_417_664]);
});

test('Guide 2.2: example C with the combined cap at 15% → coupon ₹5,995.20, total ₹1,20,263.71', () => {
  const q = buildQuoteAt(ctx({}, 15), 5, 12, { code: 'SAVE10', type: 'percent', value: 10 });
  assert.deepEqual([q.discountMinor, q.taxableMinor, q.taxMinor, q.totalMinor], [599_520, 10_191_840, 1_834_531, 12_026_371]);
});

test('Guide 5.2: a maximum discount of ₹5,000 caps SAVE10 on example C', () => {
  const q = buildQuoteAt(ctx(), 5, 12, { code: 'SAVE10', type: 'percent', value: 10, maxDiscountMinor: 500_000 });
  assert.equal(q.discountMinor, 500_000);
  assert.equal(q.totalMinor, 12_143_805);
});

test('Guide 12.5: add-on slabs — 49,000 = ₹22,424.95, 50,000 = ₹22,874.92 and the price never falls as quantity rises', () => {
  const d: any = [{ fromQty: 5_000, toQty: 10_000, percent: 5 }, { fromQty: 10_000, toQty: 50_000, percent: 10 }, { fromQty: 50_000, toQty: null, percent: 15 }];
  const rows: Array<[number, number, number]> = [[5_000, 249_997, 294_996], [10_000, 487_495, 575_244], [20_000, 937_495, 1_106_244], [49_000, 2_242_495, 2_646_144], [50_000, 2_287_492, 2_699_241], [100_000, 4_412_492, 5_206_741]];
  for (const [qty, price, total] of rows) {
    const p = addOnPrice(0.5, d, qty);
    assert.equal(p.priceMinor, price, `price ${qty}`);
    assert.equal(p.priceMinor + Math.round(p.priceMinor * 0.18), total, `total ${qty}`);
  }
  let prev = 0;
  for (let q = 1_000; q <= 120_000; q += 1_000) { const p = addOnPrice(0.5, d, q).priceMinor; assert.ok(p >= prev, `price fell at ${q}`); prev = p; }
});
