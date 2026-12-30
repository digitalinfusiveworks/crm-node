/**
 * BILLING_FAULT_FIXES part 2: F12 credits, F13 coupon cap and terms, F14 removals earn no credit, F15 seat blocks.
 * Pure rules plus stubbed persistence — no database. Run with `npm run test:node`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { couponDiscount } from '../src/services/payments/pricing';
import { parseCouponInput, couponAllowsTerm, changedTermFields } from '../src/services/payments/couponRules';
import { splitChange } from '../src/services/payments/changeSplit';
import { resizeSeatBlocks, seatFieldsFor, seatsMonthlyOf, seatBlocksOf } from '../src/services/payments/seatBlocks';
import { applyReprice, couponTermsOf, pendingCouponDiscount } from '../src/services/payments/repricing';
import { invoiceLinesFor } from '../src/services/payments/pricing';
import { availableOf, remainingOf, rolloverOf, withCredits, InsufficientCreditsError } from '../src/services/usageCreditService';
import type { IPriceSnapshot } from '../src/models/Subscription';

const UsageCreditAccount = require('../src/models/UsageCreditAccount').default;
const UsageCreditLedger = require('../src/models/UsageCreditLedger').default;
const usageCredit = require('../src/services/usageCreditService');

async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([o, k]) => o[k]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { await fn(); } finally { stubs.forEach(([o, k], i) => { o[k] = originals[i]; }); }
}

function snap(over: Partial<IPriceSnapshot> & { mods?: Array<[string, number]> } = {}): IPriceSnapshot {
  const mods = (over.mods || [['crm', 100_000]]).map(([key, monthlyMinor]) => ({ key, monthlyMinor }));
  const seats = over.seats ?? 10; const seatPriceMinor = over.seatPriceMinor ?? 50_000;
  const tierMonthlyMinor = over.tierMonthlyMinor ?? 0;
  const seatBlocks = over.seatBlocks;
  const seatsMonthly = seatBlocks ? seatBlocks.reduce((s, b) => s + b.count * b.unitMinor, 0) : seats * seatPriceMinor;
  const monthlyMinor = seatsMonthly + tierMonthlyMinor + mods.reduce((s, m) => s + m.monthlyMinor, 0);
  return { currency: 'INR', seats, seatPriceMinor, tierCode: over.tierCode ?? 'base', tierMonthlyMinor, modules: mods, monthlyMinor, termMonths: 1, grossMinor: monthlyMinor, discountMinor: 0, taxableMinor: monthlyMinor, taxMinor: Math.round(monthlyMinor * 0.18), totalMinor: Math.round(monthlyMinor * 1.18), gst: true, ...(seatBlocks ? { seatBlocks } : {}) } as IPriceSnapshot;
}
const rank = (c: string) => ({ base: 0, growth: 1, scale: 2 } as Record<string, number>)[c] ?? 0;

// ── F13 ─────────────────────────────────────────────────────────────────────

test('F13 a percent coupon is capped at maxDiscountMinor, a fixed one too, and no cap means no change', () => {
  assert.equal(couponDiscount(36_00_000, { code: 'X', type: 'percent', value: 20 }), 7_20_000, 'uncapped: 20% of a 36-month prepaid total');
  assert.equal(couponDiscount(36_00_000, { code: 'X', type: 'percent', value: 20, maxDiscountMinor: 50_000 }), 50_000, 'capped at ₹500');
  assert.equal(couponDiscount(1_00_000, { code: 'X', type: 'percent', value: 20, maxDiscountMinor: 50_000 }), 20_000, 'under the cap: unchanged');
  assert.equal(couponDiscount(100_000, { code: 'X', type: 'fixed', value: 90_000, maxDiscountMinor: 30_000 }), 30_000);
  assert.equal(couponDiscount(100_000, { code: 'X', type: 'percent', value: 50, maxDiscountMinor: null }), 50_000);
});

test('F13 the cap travels with a monthly coupon and still applies after a plan change', () => {
  const s = { ...snap(), couponCode: 'X', couponType: 'percent' as const, couponValue: 50, couponMaxDiscountMinor: 100_000 };
  assert.deepEqual(couponTermsOf(s), { code: 'X', type: 'percent', value: 50, maxDiscountMinor: 100_000 });
  assert.equal(pendingCouponDiscount(s), 100_000, '50% of 6,00,000 would be 3,00,000; the cap holds it at 1,00,000');
});

test('F13 allowed terms: empty allows every term; a list refuses the others', () => {
  assert.equal(couponAllowsTerm([], 36), true);
  assert.equal(couponAllowsTerm(undefined, 1), true);
  assert.equal(couponAllowsTerm([1, 12], 36), false);
  assert.equal(couponAllowsTerm([1, 12], 12), true);
});

test('F13 coupon input: cap and terms are validated, and both are locked terms once the coupon is in use', () => {
  const ok = parseCouponInput({ code: 'SAVE20', type: 'percent', value: 20, maxDiscountMinor: 50_000, allowedTerms: [12, 1, 12] }, false);
  assert.ok(ok.ok && ok.fields.maxDiscountMinor === 50_000);
  assert.deepEqual((ok as any).fields.allowedTerms, [1, 12]);
  assert.equal(parseCouponInput({ code: 'SAVE20', type: 'percent', value: 20, maxDiscountMinor: 0 }, false).ok, false);
  assert.equal(parseCouponInput({ code: 'SAVE20', type: 'percent', value: 20, allowedTerms: [7] }, false).ok, false);
  assert.deepEqual(changedTermFields({ code: 'A', allowedTerms: [1, 12] }, { allowedTerms: [12, 1] } as any), [], 'same set, different order: not a change');
  assert.deepEqual(changedTermFields({ code: 'A', allowedTerms: [] }, { allowedTerms: [12] } as any), ['allowedTerms']);
  assert.deepEqual(changedTermFields({ code: 'A', maxDiscountMinor: null }, { maxDiscountMinor: 100 } as any), ['maxDiscountMinor']);
});

// ── F14 ─────────────────────────────────────────────────────────────────────

test('F14 removing one module while adding another charges the FULL price of the added one now', () => {
  const current = snap({ mods: [['crm', 100_000], ['hrms', 80_000]] });
  const target = snap({ mods: [['crm', 100_000], ['finance', 120_000]] });
  const s = splitChange(current, target, rank);
  assert.equal(s.hasAdditions && s.hasRemovals, true);
  assert.deepEqual(s.immediate.modules.map((m) => m.key).sort(), ['crm', 'finance', 'hrms'], 'the removed module stays until the next charge');
  assert.equal(s.immediate.monthlyMinor - current.monthlyMinor, 120_000, 'only the addition is charged — the removal does not offset it');
  assert.equal(s.deferred, target, 'the removal is scheduled');
});

test('F14 a removal alone changes nothing now and is scheduled; an addition alone is applied now', () => {
  const current = snap({ mods: [['crm', 100_000], ['hrms', 80_000]] });
  const removeOnly = splitChange(current, snap({ mods: [['crm', 100_000]] }), rank);
  assert.equal(removeOnly.immediate.monthlyMinor, current.monthlyMinor);
  assert.ok(removeOnly.deferred);
  const addOnly = splitChange(current, snap({ mods: [['crm', 100_000], ['hrms', 80_000], ['finance', 1] ] }), rank);
  assert.equal(addOnly.deferred, null);
  assert.equal(addOnly.hasRemovals, false);
});

test('F14 a tier upgrade with a module removed charges the new tier now and keeps the module until renewal', () => {
  const current = snap({ tierCode: 'base', tierMonthlyMinor: 0, mods: [['crm', 100_000], ['hrms', 80_000]] });
  const target = snap({ tierCode: 'growth', tierMonthlyMinor: 200_000, mods: [['crm', 100_000]] });
  const s = splitChange(current, target, rank);
  assert.equal(s.immediate.tierCode, 'growth');
  assert.equal(s.immediate.modules.length, 2);
  assert.equal(s.immediate.monthlyMinor, current.monthlyMinor + 200_000);
});

test('F14 fewer seats plus a module added: the module is charged now, the seat reduction waits', () => {
  const current = snap({ seats: 10 });
  const target = snap({ seats: 6, mods: [['crm', 100_000], ['finance', 120_000]] });
  const s = splitChange(current, target, rank);
  assert.equal(s.immediate.seats, 10, 'the seats stay until the next charge');
  assert.equal(s.immediate.monthlyMinor - current.monthlyMinor, 120_000);
  assert.equal(s.deferred!.seats, 6);
});

// ── F15 ─────────────────────────────────────────────────────────────────────

test('F15 added seats pay today\'s price in their own block; existing seats keep theirs', () => {
  const blocks = resizeSeatBlocks([{ count: 10, unitMinor: 40_000 }], 14, { unitMinor: 60_000, version: 3 });
  assert.deepEqual(blocks.map((b) => [b.count, b.unitMinor]), [[10, 40_000], [4, 60_000]]);
  assert.equal(seatsMonthlyOf({ seats: 14, seatPriceMinor: 0, seatBlocks: blocks }), 10 * 40_000 + 4 * 60_000);
});

test('F15 seats at one price stay a single block, and the snapshot stores blocks only when prices differ', () => {
  assert.equal(seatFieldsFor([{ count: 5, unitMinor: 100 }, { count: 5, unitMinor: 100 }])!.seatBlocks, undefined);
  const mixed = seatFieldsFor([{ count: 10, unitMinor: 40_000 }, { count: 4, unitMinor: 60_000 }])!;
  assert.equal(mixed.seats, 14);
  assert.equal(mixed.seatBlocks!.length, 2);
  assert.equal(mixed.seatPriceMinor, Math.round((400_000 + 240_000) / 14));
});

test('F15 removing seats drops the most expensive first', () => {
  const blocks = resizeSeatBlocks([{ count: 10, unitMinor: 40_000 }, { count: 4, unitMinor: 60_000 }], 11, { unitMinor: 1 });
  assert.deepEqual(blocks.map((b) => [b.count, b.unitMinor]), [[10, 40_000], [1, 60_000]]);
});

test('F15 a snapshot without blocks reads as one block, so old data is unaffected', () => {
  assert.deepEqual(seatBlocksOf({ seats: 8, seatPriceMinor: 25_000 }).map((b) => [b.count, b.unitMinor]), [[8, 25_000]]);
  assert.deepEqual(seatBlocksOf({}), []);
});

test('F15 a platform reprice moves every block to the new unit price', () => {
  const s = snap({ seats: 14, seatPriceMinor: 45_714, seatBlocks: [{ count: 10, unitMinor: 40_000 }, { count: 4, unitMinor: 60_000 }] });
  const r = applyReprice(s, { seatPriceMinor: 70_000, tierPrices: [], modulePrices: [], effectiveAt: new Date(), actor: 't' } as any);
  assert.equal(r.seatBlocks, undefined);
  assert.equal(r.monthlyMinor, 14 * 70_000 + 100_000);
});

test('F15 invoice lines show each seat block and still add up to the taxable amount', () => {
  const s = snap({ seats: 14, seatPriceMinor: 45_714, seatBlocks: [{ count: 10, unitMinor: 40_000 }, { count: 4, unitMinor: 60_000 }] });
  const lines = invoiceLinesFor(s as any, { termMonths: 1, discountMinor: 0, taxableMinor: s.monthlyMinor })!;
  assert.ok(lines, 'lines add up to the taxable amount');
  assert.equal(lines.filter((l) => l.description.startsWith('Seats')).length, 2);
});

// ── F12 ─────────────────────────────────────────────────────────────────────

test('F12 balance rules: held credits are not available, used credits are not remaining', () => {
  const a = { planCredits: 100, purchasedCredits: 50, usedCredits: 30, reservedCredits: 10 };
  assert.equal(availableOf(a), 110);
  assert.equal(remainingOf(a), 120);
  assert.equal(availableOf({ ...a, reservedCredits: 500 }), 0);
});

test('F12 rollover keeps top-ups and charges only the use beyond the plan allowance to them', () => {
  assert.deepEqual(rolloverOf({ planCredits: 100, purchasedCredits: 50, usedCredits: 120, reservedCredits: 0 }), { purchasedCredits: 30, expired: 0 });
  assert.deepEqual(rolloverOf({ planCredits: 100, purchasedCredits: 50, usedCredits: 40, reservedCredits: 0 }), { purchasedCredits: 50, expired: 60 });
});

function fakeLedger() {
  const rows: any[] = [];
  const acc: any = { _id: 'a1', planCredits: 2, purchasedCredits: 0, usedCredits: 0, reservedCredits: 0, periodEnd: new Date(Date.now() + 86_400_000) };
  const stubs: Array<[any, string, any]> = [
    [usageCredit.hooks, 'allowanceFor', async () => 2],
    [UsageCreditAccount, 'findOne', async () => acc],
    [UsageCreditAccount, 'findOneAndUpdate', async (filter: any, update: any) => {
      const inc = update.$inc || {};
      if (filter.$expr) { // reserve: only if available >= n
        if (acc.planCredits + acc.purchasedCredits - acc.usedCredits - acc.reservedCredits < inc.reservedCredits) return null;
      } else if (filter.reservedCredits && acc.reservedCredits < filter.reservedCredits.$gte) return null;
      for (const [k, v] of Object.entries(inc)) acc[k] += v as number;
      return acc;
    }],
    [UsageCreditAccount, 'updateOne', async (_f: any, update: any) => { for (const [k, v] of Object.entries(update.$inc || {})) acc[k] += v as number; }],
    [UsageCreditLedger, 'create', async (row: any) => { rows.push(row); return row; }],
  ];
  return { acc, rows, stubs };
}

test('F12 an action is refused at zero balance and each use appears in the ledger', async () => {
  const { acc, rows, stubs } = fakeLedger();
  await withStubs(stubs, async () => {
    let ran = 0;
    await withCredits('ws1', 'aiCredits', 1, async () => { ran++; });
    await withCredits('ws1', 'aiCredits', 1, async () => { ran++; });
    await assert.rejects(withCredits('ws1', 'aiCredits', 1, async () => { ran++; }), (e: any) => e instanceof InsufficientCreditsError && e.code === 'INSUFFICIENT_CREDITS');
    assert.equal(ran, 2, 'the third action never ran');
    assert.equal(acc.usedCredits, 2);
    assert.equal(acc.reservedCredits, 0);
    assert.equal(rows.filter((r) => r.type === 'CONSUMED').length, 2, 'every use is in the ledger');
    assert.equal(rows[rows.length - 1].balanceAfter, 0);
  });
});

test('F12 a failed action gives its credit back and writes no usage', async () => {
  const { acc, rows, stubs } = fakeLedger();
  await withStubs(stubs, async () => {
    await assert.rejects(withCredits('ws1', 'whatsappCredits', 1, async () => { throw new Error('provider down'); }), /provider down/);
    assert.equal(acc.reservedCredits, 0);
    assert.equal(acc.usedCredits, 0);
    assert.equal(rows.filter((r) => r.type === 'CONSUMED').length, 0);
    await withCredits('ws1', 'whatsappCredits', 1, async () => undefined); // the credit is still there
    assert.equal(acc.usedCredits, 1);
  });
});

test('F12 when a workspace is not metered (limits not enforced / unlimited plan) the action just runs', async () => {
  let ran = false;
  await withStubs([[usageCredit.hooks, 'allowanceFor', async () => null]], async () => {
    await withCredits('ws1', 'aiCredits', 1, async () => { ran = true; });
  });
  assert.equal(ran, true);
});
