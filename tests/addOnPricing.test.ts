import test from 'node:test';
import assert from 'node:assert/strict';
import { discountPercentFor, addOnPrice, quantityProblem, usageFor, addOnName, resolveAddOn } from '../src/services/payments/addOnPricing';
import { ADDON_DEFS } from '../src/config/addOns';
import { cleanDiscounts, cleanUnitPrice } from '../src/controllers/superadminAddOns';

const RANGES = [{ fromQty: 1, toQty: 1000, percent: 5 }, { fromQty: 1000, toQty: 2000, percent: 10 }, { fromQty: 2001, toQty: null, percent: 20 }];

test('the discount is the one for the range the quantity falls in; a shared boundary goes to the higher range', () => {
  assert.equal(discountPercentFor(RANGES, 1), 5);
  assert.equal(discountPercentFor(RANGES, 999), 5);
  assert.equal(discountPercentFor(RANGES, 1000), 10);
  assert.equal(discountPercentFor(RANGES, 2000), 10);
  assert.equal(discountPercentFor(RANGES, 2001), 20);
  assert.equal(discountPercentFor(RANGES, 9_999_999), 20);
  assert.equal(discountPercentFor([], 500), 0);
  assert.equal(discountPercentFor([{ fromQty: 10, toQty: 20, percent: 5 }], 5), 0, 'outside every range: no discount');
});

test('price = quantity × price of one, less each range\'s discount on the units inside it (graduated)', () => {
  // 500 emails at ₹1 = ₹500, all inside the 5% range: ₹475
  const small = addOnPrice(1, RANGES, 500);
  assert.deepEqual({ ...small, slabs: undefined }, { unitPrice: 1, grossMinor: 50000, discountPercent: 5, discountMinor: 2500, priceMinor: 47500, effectiveUnitPrice: 0.95, slabs: undefined });
  assert.equal(small.slabs.length, 1);
  // 1,000 at ₹1: units 1–999 at 5%, unit 1000 (the shared boundary) at the higher 10% → ₹49.95 + ₹0.10 off
  const p = addOnPrice(1, RANGES, 1000);
  assert.equal(p.discountMinor, 5005);
  assert.equal(p.priceMinor, 94995);
  assert.deepEqual(p.slabs.map((s) => [s.fromUnit, s.toUnit, s.percent]), [[1, 999, 5], [1000, 1000, 10]]);
  // fractions of a rupee per email
  assert.equal(addOnPrice(0.5, [], 5000).priceMinor, 250000);
  assert.equal(addOnPrice(0.0499, [], 5000).priceMinor, 24950);
  // storage per GB
  assert.equal(addOnPrice(50, [], 10).priceMinor, 50000);
});

test('quantity must be a whole number inside min / max on the step', () => {
  const l = { minQty: 5000, maxQty: 1_000_000, stepQty: 1000 };
  assert.equal(quantityProblem(l, 5000), null);
  assert.equal(quantityProblem(l, 7000), null);
  assert.ok(quantityProblem(l, 4000));
  assert.ok(quantityProblem(l, 2_000_000));
  assert.ok(quantityProblem(l, 5500));
  assert.ok(quantityProblem(l, 'abc'));
  assert.ok(quantityProblem(l, 5000.5));
  assert.ok(quantityProblem(l, undefined));
});

test('usage grants only the chosen resource (storage in bytes) and names read well', () => {
  assert.deepEqual(usageFor(ADDON_DEFS.emailCredits, 5000), { aiCredits: 0, emailCredits: 5000, storageBytes: 0, whatsappCredits: 0 });
  assert.equal(usageFor(ADDON_DEFS.storageBytes, 2).storageBytes, 2 * 1024 ** 3);
  assert.equal(addOnName(ADDON_DEFS.emailCredits, 5000), '5,000 emails');
  assert.equal(addOnName(ADDON_DEFS.storageBytes, 10), '10 GB storage');
});

test('a resource with no row is off, charges GST by default and uses the code defaults', () => {
  const r = resolveAddOn(ADDON_DEFS.aiCredits, null);
  assert.equal(r.isActive, false);
  assert.equal(r.gstApplicable, true);
  assert.equal(r.minQty, ADDON_DEFS.aiCredits.defaultMin);
  assert.deepEqual(resolveAddOn(ADDON_DEFS.aiCredits, { gstApplicable: false }).gstApplicable, false);
});

test('prices saved in the older per-1,000 shape are carried over as the price of one', () => {
  const r = resolveAddOn(ADDON_DEFS.emailCredits, { isActive: true, prices: [{ currency: 'INR', tiers: [{ fromQty: 5000, unitPriceMinor: 50000 }] }] });
  assert.equal(r.unitPrices.INR, 0.5);
  const s = resolveAddOn(ADDON_DEFS.storageBytes, { prices: [{ currency: 'INR', tiers: [{ fromQty: 1, unitPriceMinor: 5000 }] }] });
  assert.equal(s.unitPrices.INR, 50);
});

test('admin: price of one must be positive with at most 4 decimals', () => {
  assert.deepEqual(cleanUnitPrice('0.5'), { price: 0.5 });
  assert.deepEqual(cleanUnitPrice(0.0499), { price: 0.0499 });
  assert.ok('error' in cleanUnitPrice(0));
  assert.ok('error' in cleanUnitPrice(''));
  assert.ok('error' in cleanUnitPrice('abc'));
  assert.ok('error' in cleanUnitPrice(0.123456));
});

test('admin: discount ranges are validated and sorted; touching boundaries are fine, overlaps are not', () => {
  assert.deepEqual(cleanDiscounts(RANGES), { discounts: RANGES });
  assert.deepEqual(cleanDiscounts([{ fromQty: 1000, toQty: 2000, percent: 10 }, { fromQty: 1, toQty: 1000, percent: 5 }]), { discounts: [{ fromQty: 1, toQty: 1000, percent: 5 }, { fromQty: 1000, toQty: 2000, percent: 10 }] });
  assert.deepEqual(cleanDiscounts([]), { discounts: [] });
  assert.ok('error' in cleanDiscounts([{ fromQty: 1, toQty: 1500, percent: 5 }, { fromQty: 1000, toQty: 2000, percent: 10 }]));
  assert.ok('error' in cleanDiscounts([{ fromQty: 1, toQty: null, percent: 5 }, { fromQty: 1000, toQty: 2000, percent: 10 }]));
  assert.ok('error' in cleanDiscounts([{ fromQty: 5, toQty: 2, percent: 5 }]));
  assert.ok('error' in cleanDiscounts([{ fromQty: 1, toQty: 10, percent: 120 }]));
  assert.ok('error' in cleanDiscounts([{ fromQty: 0, toQty: 10, percent: 5 }]));
});

// ─── F09: no discount cliff ────────────────────────────────────────────────

const EMAIL_RANGES = [{ fromQty: 5000, toQty: 9999, percent: 5 }, { fromQty: 10000, toQty: 49999, percent: 10 }, { fromQty: 50000, toQty: null, percent: 15 }];
const SHARED_BOUNDARY = [{ fromQty: 5000, toQty: 10000, percent: 5 }, { fromQty: 10000, toQty: 50000, percent: 10 }, { fromQty: 50000, toQty: null, percent: 15 }];

test('F09 ranges 5,000+ 5%, 10,000+ 10%, 50,000+ 15% at ₹0.50: 49,000 emails = ₹22,424.95 and 50,000 = ₹22,874.92', () => {
  for (const ranges of [EMAIL_RANGES, SHARED_BOUNDARY]) {
    assert.equal(addOnPrice(0.5, ranges, 49_000).priceMinor, 2_242_495);
    assert.equal(addOnPrice(0.5, ranges, 50_000).priceMinor, 2_287_492);
  }
  // The old cliff: 49,000 cost ₹22,050 and 50,000 cost ₹21,250 — more emails for less money.
});

test('F09 the price never falls as the quantity rises', () => {
  for (const ranges of [EMAIL_RANGES, SHARED_BOUNDARY, RANGES]) {
    let last = -1;
    for (let q = 1; q <= 120_000; q += q < 200 ? 1 : 97) {
      const p = addOnPrice(0.5, ranges, q).priceMinor;
      assert.ok(p >= last, `price fell at ${q}: ${p} < ${last}`);
      last = p;
    }
  }
});

test('F09 the slab breakdown adds up to the price: gross − discounts, rounded once', () => {
  const p = addOnPrice(0.5, EMAIL_RANGES, 49_000);
  assert.deepEqual(p.slabs.map((s) => [s.fromUnit, s.toUnit, s.percent]), [[1, 4999, 0], [5000, 9999, 5], [10000, 49000, 10]]);
  assert.equal(p.grossMinor, 2_450_000);
  assert.equal(p.discountMinor, 207_505);
  assert.equal(p.priceMinor, p.grossMinor - p.discountMinor);
  assert.equal(addOnPrice(2, [], 10).slabs.length, 1);
  assert.equal(addOnPrice(2, [], 0).slabs.length, 0);
});

// ─── F12: AI / WhatsApp credits are not sold until they are metered ─────────

test('F12 every add-on resource is metered, so each can be put on sale; a resource that were not metered would stay off', () => {
  for (const r of ['aiCredits', 'whatsappCredits', 'emailCredits', 'storageBytes'] as const) {
    assert.equal(resolveAddOn(ADDON_DEFS[r], { isActive: true, unitPrices: [{ currency: 'INR', unitPrice: 1 }] } as any).isActive, true, r);
  }
});

