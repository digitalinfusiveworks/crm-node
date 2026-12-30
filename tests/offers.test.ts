/**
 * Offer discounts (price → "off" set by the SuperAdmin) — the pure parts:
 * offer price maths, list vs offer on quotes and lines, term comparison with
 * per-term discounts, tier codes and which tiers can be sold.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuote, quoteLines, offerPrice, offPercentOf } from '../src/services/payments/pricing';
import { buildQuoteAt, termOptions } from '../src/services/payments/catalogService';
import type { PriceContext, QuoteResult } from '../src/services/payments/catalogService';
import { termOfferFor, allTermOffers } from '../src/services/payments/pricingSettings';
import { DEFAULT_TERM_OFFERS } from '../src/models/PricingSettings';
import { TIER_CODE_RE, RESERVED_TIER_CODES, isSellableTier } from '../src/config/plans';

test('offerPrice: item discount then term discount, rounded once; never below 0 or above the list', () => {
  assert.equal(offerPrice(49900, 40, 0), 29940);
  assert.equal(offerPrice(49900, 0, 0), 49900);
  assert.equal(offerPrice(100000, 20, 10), 72000);
  assert.equal(offerPrice(0, 50, 50), 0);
  assert.equal(offerPrice(10000, 200, 0), 500);       // clamped to 95%
  assert.equal(offerPrice(10000, -5, -5), 10000);     // negatives are ignored
});

test('offPercentOf: whole percent off, 0 when there is no discount', () => {
  assert.equal(offPercentOf(49900, 29940), 40);
  assert.equal(offPercentOf(1000, 1000), 0);
  assert.equal(offPercentOf(0, 0), 0);
});

test('buildQuote without list prices behaves exactly as before (no savings)', () => {
  const q = buildQuote({ currency: 'INR', seats: { count: 2, unitMinor: 29900 }, tier: { code: 'base', monthlyMinor: 0 }, modules: [{ key: 'crm', monthlyMinor: 99900 }], termMonths: 12, gst: true });
  assert.equal(q.grossMinor, (59800 + 99900) * 12);
  assert.equal(q.listGrossMinor, q.grossMinor);
  assert.equal(q.offerSavingsMinor, 0);
  assert.equal(q.offPercent, 0);
});

test('buildQuote with list prices: gross is the offer price, list gross and savings are reported', () => {
  const q = buildQuote({
    currency: 'INR',
    seats: { count: 1, unitMinor: 29900, listUnitMinor: 49900 },
    tier: { code: 'base', monthlyMinor: 0 },
    modules: [{ key: 'crm', monthlyMinor: 29940, listMonthlyMinor: 49900 }],
    termMonths: 12, gst: true,
  });
  assert.equal(q.monthlyMinor, 29900 + 29940);
  assert.equal(q.listMonthlyMinor, 49900 + 49900);
  assert.equal(q.grossMinor, (29900 + 29940) * 12);
  assert.equal(q.listGrossMinor, 99800 * 12);
  assert.equal(q.offerSavingsMinor, q.listGrossMinor - q.grossMinor);
  assert.equal(q.offPercent, 40);
  // tax is on what the customer pays
  assert.equal(q.taxableMinor, q.grossMinor);
  assert.equal(q.taxMinor, Math.round(q.grossMinor * 0.18));
  const lines = quoteLines(q);
  const seat = lines.find((l) => l.type === 'SEAT')!;
  const crm = lines.find((l) => l.type === 'MODULE')!;
  assert.equal(seat.listAmountMinor, 49900 * 12);
  assert.equal(seat.offPercent, 40);
  assert.equal(crm.listAmountMinor, 49900 * 12);
  assert.equal(crm.offPercent, 40);
  // SEAT + MODULE + TIER (+ DISCOUNT) = taxable: list amounts are display only
  const sum = lines.filter((l) => l.type !== 'TAX').reduce((s, l) => s + l.amountMinor, 0);
  assert.equal(sum, q.taxableMinor);
});

test('the tax line says Tax, not GST', () => {
  const q = buildQuote({ currency: 'INR', seats: { count: 1, unitMinor: 10000 }, tier: { code: 'base', monthlyMinor: 0 }, modules: [{ key: 'crm', monthlyMinor: 10000 }], termMonths: 1, gst: true });
  assert.equal(quoteLines(q).find((l) => l.type === 'TAX')!.label, 'Tax @ 18%');
  const x = buildQuote({ currency: 'USD', seats: { count: 1, unitMinor: 1000 }, tier: { code: 'base', monthlyMinor: 0 }, modules: [{ key: 'crm', monthlyMinor: 1000 }], termMonths: 1, gst: false });
  assert.equal(quoteLines(x).find((l) => l.type === 'TAX')!.label, 'Tax (export of services) @ 0%');
});

const ctx = (termOffers: any[]): PriceContext => ({
  currency: 'INR', gst: true, pricingVersion: '2026.12.1',
  seat: { listUnitMinor: 50000, percent: 10 },
  tier: { code: 'growth', listMonthlyMinor: 100000, percent: 20 },
  modules: [{ key: 'crm', listMonthlyMinor: 50000, percent: 40 }],
  settings: { termOffers } as any,
});

test('buildQuoteAt stacks the item discount and the billing term discount', () => {
  const offers = [{ termMonths: 1, discountPercent: 0 }, { termMonths: 12, discountPercent: 10 }, { termMonths: 24, discountPercent: 15 }, { termMonths: 36, discountPercent: 20 }];
  const monthly = buildQuoteAt(ctx(offers), 2, 1);
  assert.equal(monthly.seatPriceMinor, 45000);               // 50000 − 10%
  assert.equal(monthly.tierMonthlyMinor, 80000);              // 100000 − 20%
  assert.equal(monthly.modules[0].monthlyMinor, 30000);       // 50000 − 40%
  assert.equal(monthly.monthlyMinor, 2 * 45000 + 80000 + 30000);
  const year = buildQuoteAt(ctx(offers), 2, 12);
  assert.equal(year.seatPriceMinor, 40500);                   // 45000 − 10% more
  assert.equal(year.grossMinor, year.monthlyMinor * 12);
  assert.ok(year.listGrossMinor > year.grossMinor);
  assert.ok(year.offPercent > monthly.offPercent);
});

test('a coupon is applied on top of the offer price', () => {
  const q = buildQuoteAt(ctx([]), 1, 12, { code: 'X10', type: 'percent', value: 10 });
  assert.equal(q.discountMinor, Math.round(q.grossMinor * 0.1));
  assert.equal(q.taxableMinor, q.grossMinor - q.discountMinor);
});

test('termOptions: every term priced with its own offer, badge and list price', async () => {
  const offers = [{ termMonths: 1, discountPercent: 0 }, { termMonths: 12, discountPercent: 10, badge: 'Most popular' }, { termMonths: 24, discountPercent: 15 }, { termMonths: 36, discountPercent: 20, badge: 'Best value' }];
  const c = ctx(offers);
  const r = { pricing: c, seats: 2 } as unknown as QuoteResult;
  const t = await termOptions(r);
  assert.deepEqual(t.map((x) => x.termMonths), [1, 12, 24, 36]);
  assert.equal(t[1].badge, 'Most popular');
  assert.equal(t[3].badge, 'Best value');
  assert.equal(t[2].termDiscountPercent, 15);
  assert.ok(t[3].grossMinor < t[2].grossMinor / 24 * 36);   // longer = cheaper per month
  for (const x of t) assert.ok(x.listGrossMinor >= x.grossMinor);
  assert.equal(t[0].billingType, 'recurring');
  assert.equal(t[1].billingType, 'prepaid');
});

test('term offers: defaults give no discount (existing prices never change by themselves) and a missing term is 0', () => {
  assert.ok(DEFAULT_TERM_OFFERS.every((o) => o.discountPercent === 0));
  assert.equal(termOfferFor(undefined, 12).discountPercent, 0);
  assert.equal(termOfferFor({ termOffers: [{ termMonths: 12, discountPercent: 7 }] } as any, 12).discountPercent, 7);
  assert.equal(termOfferFor({ termOffers: [{ termMonths: 12, discountPercent: 7 }] } as any, 24).discountPercent, 0);
  assert.deepEqual(allTermOffers(undefined).map((o) => o.termMonths), [1, 12, 24, 36]);
});

test('tier codes: slug rule, reserved codes, and which tiers can be sold', () => {
  for (const ok of ['scale', 'pro-5000', 'big_team', 'a1']) assert.ok(TIER_CODE_RE.test(ok), ok);
  for (const bad of ['', 'A', '1x', 'has space', 'x'.repeat(31), 'UPPER']) assert.ok(!TIER_CODE_RE.test(bad), bad);
  assert.deepEqual([...RESERVED_TIER_CODES].sort(), ['enterprise', 'free']);
  assert.ok(isSellableTier({ code: 'scale', isPublic: true }));
  assert.ok(isSellableTier({ code: 'base' }));
  assert.ok(!isSellableTier({ code: 'free', isPublic: true }));
  assert.ok(!isSellableTier({ code: 'enterprise', isPublic: true }));
  assert.ok(!isSellableTier({ code: 'scale', isPublic: false }));
  assert.ok(!isSellableTier(undefined));
});

test('allTermOffers returns plain objects that survive a spread (stored offers are subdocuments)', () => {
  const { allTermOffers } = require('../src/services/payments/pricingSettings');
  // A stand-in for a Mongoose subdocument: the fields are getters on the prototype, not own properties.
  class Sub { constructor(private _doc: any) {} get termMonths() { return this._doc.termMonths; } get discountPercent() { return this._doc.discountPercent; } get badge() { return this._doc.badge; } }
  const stored = [1, 12, 24, 36].map((t) => new Sub({ termMonths: t, discountPercent: t === 12 ? 10 : 0, badge: t === 12 ? 'Most popular' : undefined }));
  const offers = allTermOffers({ termOffers: stored as any }).map((o: any) => ({ ...o }));
  assert.deepEqual(offers.map((o: any) => o.termMonths), [1, 12, 24, 36]);
  assert.equal(offers[1].discountPercent, 10);
  assert.equal(offers[1].badge, 'Most popular');
});
