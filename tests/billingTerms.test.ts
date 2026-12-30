import test from 'node:test';
import assert from 'node:assert/strict';
import { BILLING_TERMS, cleanTerms, termsOrAll, ADDON_DEFS } from '../src/config/addOns';
import { resolveAddOn } from '../src/services/payments/addOnPricing';
import { termOptions } from '../src/services/payments/catalogService';
import type { PriceContext, QuoteResult } from '../src/services/payments/catalogService';

test('cleanTerms accepts any non-empty mix of 1, 12, 24, 36 and returns it ascending without repeats', () => {
  assert.deepEqual(cleanTerms([36, 1, 1, 12]), [1, 12, 36]);
  assert.deepEqual(cleanTerms(['12']), [12]);
  assert.deepEqual([...BILLING_TERMS], [1, 12, 24, 36]);
});

test('cleanTerms refuses an empty list, other numbers and non-lists', () => {
  assert.equal(cleanTerms([]), null);
  assert.equal(cleanTerms([0]), null);
  assert.equal(cleanTerms([1, 121]), null);
  assert.equal(cleanTerms([1.5]), null);
  assert.equal(cleanTerms('1'), null);
  assert.equal(cleanTerms(undefined), null);
});

test('termsOrAll: nothing stored (or something unreadable) means every term is on offer', () => {
  assert.deepEqual(termsOrAll(undefined), [1, 12, 24, 36]);
  assert.deepEqual(termsOrAll([]), [1, 12, 24, 36]);
  assert.deepEqual(termsOrAll([24, 12]), [12, 24]);
});

test('an add-on is sold for every term until the SuperAdmin limits it', () => {
  assert.deepEqual(resolveAddOn(ADDON_DEFS.aiCredits, null).allowedTerms, [1, 12, 24, 36]);
  assert.deepEqual(resolveAddOn(ADDON_DEFS.aiCredits, { isActive: true, allowedTerms: [1] }).allowedTerms, [1]);
  assert.deepEqual(resolveAddOn(ADDON_DEFS.storageBytes, { allowedTerms: [36, 12] }).allowedTerms, [12, 36]);
});

const quoteFor = (allowedTerms?: number[]): QuoteResult => ({
  quote: { monthlyMinor: 0 } as any, lines: [], tierCode: 'base' as any, modules: [], seats: 2, coupon: null, plan: {} as any,
  pricing: {
    currency: 'INR', gst: true, pricingVersion: 'v', seat: { listUnitMinor: 50000, percent: 0 }, tier: { code: 'base', listMonthlyMinor: 0, percent: 0 },
    modules: [{ key: 'crm', listMonthlyMinor: 50000, percent: 0 }], allowedTerms,
    settings: { termOffers: [{ termMonths: 1, discountPercent: 0 }, { termMonths: 12, discountPercent: 10 }, { termMonths: 24, discountPercent: 15 }, { termMonths: 36, discountPercent: 20 }] } as any,
  } as PriceContext,
});

test('the term picker lists only the terms every chosen module allows', async () => {
  assert.deepEqual((await termOptions(quoteFor())).map((t) => t.termMonths), [1, 12, 24, 36]);
  assert.deepEqual((await termOptions(quoteFor([1, 12]))).map((t) => t.termMonths), [1, 12]);
  assert.deepEqual((await termOptions(quoteFor([36]))).map((t) => t.termMonths), [36]);
  assert.deepEqual(await termOptions(quoteFor([])), []);
});

test('a duration the admin created (6 months) is accepted and used once it exists', () => {
  assert.deepEqual(cleanTerms([6, 1]), [1, 6]);
  assert.deepEqual(termsOrAll([6, 12], [1, 6, 12, 24, 36]), [6, 12]);
  assert.deepEqual(termsOrAll([6], [1, 12, 24, 36]), [1, 12, 24, 36], 'a removed duration falls back to everything on sale');
});

test('credits always expire with the duration bought: the carry-over option is retired', () => {
  assert.equal(resolveAddOn(ADDON_DEFS.emailCredits, { isActive: true, carriesOver: true } as any).carriesOver, false);
  assert.equal(resolveAddOn(ADDON_DEFS.emailCredits, null).carriesOver, false);
});

test('term options include created durations, in order', async () => {
  const q = quoteFor();
  (q.pricing.settings as any).termOffers.push({ termMonths: 6, discountPercent: 5 });
  assert.deepEqual((await termOptions(q)).map((t) => t.termMonths), [1, 6, 12, 24, 36]);
});
