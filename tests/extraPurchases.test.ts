/**
 * Extra purchases (seats + modules bought on top of a running plan, each with its own term) and the common pool.
 * No database: Mongoose lookups are stubbed. Run with `npm run test:node`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import ExtraPurchase from '../src/models/ExtraPurchase';
import { summariseExtras, poolSeatLimit, isRunning } from '../src/services/extraPool';
import { applyPaymentEffect } from '../src/services/payments/paymentEffects';
import { buildQuoteAt, PriceContext } from '../src/services/payments/catalogService';
import { addOnPrice } from '../src/services/payments/addOnPricing';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

test('pool: seats add up, modules are the union, and an ended or future extra counts for nothing', () => {
  const now = d('2027-03-01');
  const pool = summariseExtras([
    { seats: 20, modules: ['crm', 'projects'], startsAt: d('2027-01-01'), endsAt: d('2027-07-01') },
    { seats: 5, modules: ['hrms'], startsAt: d('2027-02-01'), endsAt: d('2027-04-01') },
    { seats: 99, modules: ['finance'], startsAt: d('2026-01-01'), endsAt: d('2027-02-01') },       // ended
    { seats: 7, modules: ['marketing'], startsAt: d('2027-05-01'), endsAt: d('2027-09-01') },      // not started
    { seats: 3, modules: ['crm'], startsAt: d('2027-01-01'), endsAt: d('2027-12-01'), status: 'expired' },
  ], now);
  assert.equal(pool.count, 2);
  assert.equal(pool.seats, 25);
  assert.deepEqual([...pool.modules].sort(), ['crm', 'hrms', 'projects']);
  assert.equal(pool.endsAt?.toISOString(), d('2027-07-01').toISOString());
  assert.equal(isRunning({ startsAt: d('2027-01-01'), endsAt: d('2027-03-01') }, now), false); // ends exactly now
});

test('pool: 10 seats + an extra 20 gives 30; with no paid main plan the owner seat is one; unlimited stays unlimited', () => {
  const pool = summariseExtras([{ seats: 20, modules: ['crm'], startsAt: d('2027-01-01'), endsAt: d('2028-01-01') }], d('2027-02-01'));
  assert.equal(poolSeatLimit(10, true, pool), 30);
  assert.equal(poolSeatLimit(null, true, pool), null);
  assert.equal(poolSeatLimit(1, false, pool), 21);
  assert.equal(poolSeatLimit(10, true, summariseExtras([])), 10);
});

const ctx = (): PriceContext => ({
  currency: 'INR', gst: true, pricingVersion: 'test',
  seat: { listUnitMinor: 49900, percent: 0 },
  tier: { code: 'base', listMonthlyMinor: 0, percent: 0 },
  modules: [{ key: 'crm', listMonthlyMinor: 99900, percent: 0 }, { key: 'projects', listMonthlyMinor: 69900, percent: 0 }],
  settings: { termOffers: [
    { termMonths: 1, discountPercent: 0 }, { termMonths: 12, discountPercent: 10 }, { termMonths: 24, discountPercent: 15 }, { termMonths: 36, discountPercent: 20 },
  ] } as any,
});

test('quote: the same seats and modules cost less per month on a longer term, and the total follows the term', () => {
  const one = buildQuoteAt(ctx(), 20, 1);
  const year = buildQuoteAt(ctx(), 20, 12);
  assert.equal(one.monthlyMinor, 20 * 49900 + 99900 + 69900);
  assert.equal(one.grossMinor, one.monthlyMinor);
  assert.ok(year.monthlyMinor < one.monthlyMinor);
  assert.equal(year.grossMinor, year.monthlyMinor * 12);
  assert.equal(year.totalMinor, year.taxableMinor + year.taxMinor);
});

function intent(over: Record<string, any> = {}) {
  const snap = buildQuoteAt(ctx(), 20, 12);
  return {
    _id: 'int1', workspaceId: 'ws1', currency: 'INR', amountMinor: snap.taxableMinor, taxMinor: snap.taxMinor, totalMinor: snap.totalMinor,
    metadata: { snapshot: { currency: 'INR', seats: 20, seatPriceMinor: snap.seatPriceMinor, tierCode: 'base', tierMonthlyMinor: 0, modules: snap.modules.map((m) => ({ key: m.key, monthlyMinor: m.monthlyMinor })),
      monthlyMinor: snap.monthlyMinor, termMonths: 12, grossMinor: snap.grossMinor, discountMinor: 0, taxableMinor: snap.taxableMinor, taxMinor: snap.taxMinor, totalMinor: snap.totalMinor, gst: true },
      termMonths: 12, seats: 20, modules: ['crm', 'projects'], ...over },
  } as any;
}

async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([o, k]) => o[k]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { await fn(); } finally { stubs.forEach(([o, k], i) => { o[k] = originals[i]; }); }
}

test('payment of an extra purchase creates ONE separate record for its own term and leaves the main plan alone', async () => {
  const created: any[] = [];
  const paidAt = d('2027-01-31');
  await withStubs([
    [ExtraPurchase, 'findOne', () => ({ session: async () => null })],
    [ExtraPurchase, 'create', async (rows: any[]) => { created.push(...rows); return rows; }],
  ], async () => {
    const out = await applyPaymentEffect({ workspaceId: 'ws1', gateway: 'razorpay', purpose: 'extra_purchase', intent: intent(), payment: { amountMinor: 1 } as any, paidAt, paymentIndex: 2, actor: 'system' } as any);
    assert.equal(created.length, 1);
    const row = created[0];
    assert.equal(row.seats, 20);
    assert.deepEqual(row.modules, ['crm', 'projects']);
    assert.equal(row.termMonths, 12);
    assert.equal(row.startsAt.toISOString(), paidAt.toISOString());
    assert.equal(row.endsAt.toISOString(), d('2028-01-31').toISOString());
    assert.equal(out.subscription, undefined);                 // the main subscription is not touched
    assert.equal(out.lines?.reduce((s, l) => s + l.amountMinor, 0), intent().amountMinor); // invoice lines add up to the taxable amount
  });
});

test('payment of an extra purchase is idempotent: a re-run creates nothing new', async () => {
  const existing = { startsAt: d('2027-01-01'), endsAt: d('2028-01-01') };
  let createdCount = 0;
  await withStubs([
    [ExtraPurchase, 'findOne', () => ({ session: async () => existing })],
    [ExtraPurchase, 'create', async () => { createdCount++; return []; }],
  ], async () => {
    await applyPaymentEffect({ workspaceId: 'ws1', gateway: 'razorpay', purpose: 'extra_purchase', intent: intent(), payment: {} as any, paidAt: d('2027-01-02'), paymentIndex: 2, actor: 'system' } as any);
    assert.equal(createdCount, 0);
  });
});

test('an extra purchase order with no price details is held for review, not applied', async () => {
  await withStubs([[ExtraPurchase, 'findOne', () => ({ session: async () => null })]], async () => {
    await assert.rejects(() => applyPaymentEffect({ workspaceId: 'ws1', gateway: 'razorpay', purpose: 'extra_purchase', intent: { _id: 'x', metadata: {}, currency: 'INR', amountMinor: 1, taxMinor: 0, totalMinor: 1 } as any, payment: {} as any, paidAt: new Date(), paymentIndex: 2, actor: 'system' } as any), /no price snapshot/);
  });
});

test('add-on term: N months buys N times the amount, and the volume discount applies to the whole amount', () => {
  const discounts = [{ fromQty: 5000, toQty: 10000, percent: 5 }, { fromQty: 10000, toQty: null, percent: 10 }] as any;
  const oneMonth = addOnPrice(0.5, discounts, 5000);
  const sixMonths = addOnPrice(0.5, discounts, 5000 * 6);
  assert.ok(sixMonths.priceMinor > oneMonth.priceMinor * 5);   // roughly six times…
  assert.ok(sixMonths.priceMinor <= oneMonth.priceMinor * 6);  // …never more, and cheaper per unit thanks to the bigger slabs
});
