/**
 * Coupons (COUPONS_PLAN.md rev 2).
 *
 * Part 1 — pure rules, always run: input validation, term lock, state labels,
 * the code-guessing guard, invoice lines with a discount, quote maths.
 *
 * Part 2 — the hold / redeem / release counters against a REAL MongoDB. Skipped
 * unless COUPON_TEST_MONGO_URI points at a throwaway database, e.g.
 *   COUPON_TEST_MONGO_URI="mongodb://127.0.0.1:27017/kf-coupon-test" npm test
 * The database is dropped at the end, so never point it at real data.
 */
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  parseCouponInput, changedTermFields, couponState, couponLabel, normaliseCode, CouponGuessGuard,
} from '../src/services/payments/couponRules';
import { invoiceLineFor } from '../src/services/payments/invoiceService';
import { buildQuote, couponDiscount, MIN_CHARGE_MINOR } from '../src/services/payments/pricing';

const tier = { code: 'growth', monthlyMinor: 2_499_00, version: 1 };
const mods = [{ key: 'crm', monthlyMinor: 999_00, version: 1 }];

// ─── Part 1: pure rules ────────────────────────────────────────────────────

test('Codes are trimmed and upper-cased', () => {
  assert.equal(normaliseCode('  diwali20 '), 'DIWALI20');
  assert.equal(normaliseCode(undefined), '');
});

test('Create: a valid percent coupon parses; defaults appliesTo to both', () => {
  const r = parseCouponInput({ code: 'save10', type: 'percent', value: 10 }, false);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.fields.code, 'SAVE10');
    assert.equal(r.fields.appliesTo, 'both');
    assert.equal(r.fields.currency, null);
  }
});

test('Create: rejects bad code, bad percent, fixed without currency, bad dates, bad limit', () => {
  const cases: Array<[any, string]> = [
    [{ code: 'ab', type: 'percent', value: 10 }, 'code'],
    [{ code: 'BAD CODE', type: 'percent', value: 10 }, 'code'],
    [{ code: 'P101', type: 'percent', value: 101 }, 'value'],
    [{ code: 'PZERO', type: 'percent', value: 0 }, 'value'],
    [{ code: 'PFRAC', type: 'percent', value: 12.5 }, 'value'],
    [{ code: 'FIX', type: 'fixed', value: 50000 }, 'currency'],
    [{ code: 'FIXEUR', type: 'fixed', value: 50000, currency: 'EUR' }, 'currency'],
    [{ code: 'KIND', type: 'bogo', value: 1 }, 'type'],
    [{ code: 'SCOPE', type: 'percent', value: 5, appliesTo: 'annual' }, 'appliesTo'],
    [{ code: 'DATES', type: 'percent', value: 5, validFrom: '2026-12-01', validUntil: '2026-11-01' }, 'validUntil'],
    [{ code: 'NODATE', type: 'percent', value: 5, validUntil: 'not a date' }, 'validUntil'],
    [{ code: 'LIMIT', type: 'percent', value: 5, maxRedemptions: 0 }, 'maxRedemptions'],
  ];
  for (const [body, field] of cases) {
    const r = parseCouponInput(body, false);
    assert.equal(r.ok, false, JSON.stringify(body));
    if (!r.ok) assert.equal(r.field, field, JSON.stringify(body));
  }
});

test('Create: fixed with currency, empty limit = unlimited, empty date = cleared', () => {
  const r = parseCouponInput({ code: 'FLAT500', type: 'fixed', value: 500_00, currency: 'INR', maxRedemptions: '', validUntil: '' }, false);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.fields.currency, 'INR');
    assert.equal(r.fields.maxRedemptions, null);
    assert.equal(r.fields.validUntil, null);
  }
});

test('Update: partial body is checked against the stored coupon', () => {
  const current = { type: 'fixed' as const, value: 500_00, currency: 'INR' as const, validFrom: new Date('2026-11-01') };
  // Removing the currency of a fixed coupon is refused.
  const r1 = parseCouponInput({ currency: null }, true, current);
  assert.equal(r1.ok, false);
  // An end date before the stored start date is refused.
  const r2 = parseCouponInput({ validUntil: '2026-10-01' }, true, current);
  assert.equal(r2.ok, false);
  // Only description: fine, nothing else touched.
  const r3 = parseCouponInput({ description: 'Festive offer' }, true, current);
  assert.ok(r3.ok);
  if (r3.ok) assert.deepEqual(Object.keys(r3.fields), ['description']);
});

test('Term lock: only real changes to code / type / value / currency / appliesTo count', () => {
  const current = { code: 'SAVE10', type: 'percent', value: 10, currency: null, appliesTo: 'both', description: 'x' };
  assert.deepEqual(changedTermFields(current, { description: 'y', maxRedemptions: 5, isActive: false }), []);
  assert.deepEqual(changedTermFields(current, { code: 'SAVE10', value: 10 }), []);
  assert.deepEqual(changedTermFields(current, { value: 15, appliesTo: 'prepaid' }), ['value', 'appliesTo']);
  assert.deepEqual(changedTermFields(current, { currency: null }), []);
});

test('State: inactive / expired / exhausted (held uses count) / scheduled / active', () => {
  const now = new Date('2026-10-12T12:00:00Z');
  const base = { isActive: true, redemptionCount: 0, heldCount: 0, maxRedemptions: null as number | null };
  assert.equal(couponState({ ...base, isActive: false }, now), 'inactive');
  assert.equal(couponState({ ...base, validUntil: new Date('2026-10-01') }, now), 'expired');
  assert.equal(couponState({ ...base, maxRedemptions: 3, redemptionCount: 2, heldCount: 1 }, now), 'exhausted');
  assert.equal(couponState({ ...base, maxRedemptions: 3, redemptionCount: 2, heldCount: 0 }, now), 'active');
  assert.equal(couponState({ ...base, validFrom: new Date('2026-11-01') }, now), 'scheduled');
  assert.equal(couponState(base, now), 'active');
});

test('Label: percent and fixed amounts in INR / USD', () => {
  assert.equal(couponLabel({ type: 'percent', value: 20 }), '20% off');
  assert.equal(couponLabel({ type: 'fixed', value: 1_500_00, currency: 'INR' }), '₹1,500 off');
  assert.equal(couponLabel({ type: 'fixed', value: 12_50, currency: 'USD' }), '$12.50 off');
});

test('Guessing guard: 10 unknown codes per window, then a wait; the window slides', () => {
  const g = new CouponGuessGuard(3, 60_000);
  const t0 = 1_000_000;
  for (let i = 0; i < 3; i++) { assert.equal(g.retryAfter('ws1', t0 + i), 0); g.miss('ws1', t0 + i); }
  assert.ok(g.retryAfter('ws1', t0 + 10) > 0);
  assert.equal(g.retryAfter('ws2', t0 + 10), 0, 'another workspace is not affected');
  assert.equal(g.retryAfter('ws1', t0 + 60_001), 0, 'oldest miss has left the window');
});

test('Invoice line with a coupon: list price − discount = taxable; without: unchanged', () => {
  const pay = { taxableMinor: 3_198_40, discountMinor: 799_60, couponCode: 'SAVE20', periodStart: undefined, periodEnd: undefined };
  const l = invoiceLineFor(pay as any, 'Growth plan, monthly', '998314');
  assert.equal(l.amountMinor, 3_198_40, 'the line amount stays the taxable value');
  assert.equal(l.grossMinor! - l.discountMinor!, l.amountMinor);
  assert.equal(l.grossMinor, 3_998_00);
  assert.equal(l.discountLabel, 'Less: coupon SAVE20');
  const plain = invoiceLineFor({ ...pay, discountMinor: 0, couponCode: undefined } as any, 'x');
  assert.equal(plain.grossMinor, undefined);
  assert.equal(plain.discountMinor, undefined);
});

test('Quote: one-time coupon — prepaid discounts the whole term, monthly only the first charge', () => {
  const prepaid = buildQuote({ currency: 'INR', tier, modules: mods, termMonths: 24, coupon: { code: 'P10', type: 'percent', value: 10 } });
  assert.equal(prepaid.grossMinor, (2_499_00 + 999_00) * 24);
  assert.equal(prepaid.discountMinor, Math.round(prepaid.grossMinor / 10));
  assert.equal(prepaid.taxableMinor, prepaid.grossMinor - prepaid.discountMinor);
  const monthly = buildQuote({ currency: 'INR', tier, modules: mods, termMonths: 1, coupon: { code: 'F500', type: 'fixed', value: 500_00 } });
  assert.equal(monthly.discountMinor, 500_00);
  assert.equal(monthly.recurring!.taxableMinor, 3_498_00, 'the regular monthly charge has no discount');
});

test('Quote: a 100% prepaid coupon totals ₹0 — below the gateway minimum, so checkout refuses it', () => {
  const q = buildQuote({ currency: 'INR', tier, modules: mods, termMonths: 12, coupon: { code: 'FREE', type: 'percent', value: 100 } });
  assert.equal(q.totalMinor, 0);
  assert.ok(q.totalMinor < MIN_CHARGE_MINOR);
  assert.equal(couponDiscount(1_000_00, { code: 'BIG', type: 'fixed', value: 5_000_00 }), 1_000_00, 'never more than the total');
});

// ─── Part 2: counters against a real MongoDB ──────────────────────────────

const MONGO = process.env.COUPON_TEST_MONGO_URI;

describe('Coupon holds against MongoDB', { skip: MONGO ? false : 'set COUPON_TEST_MONGO_URI to run' }, () => {
  let Coupon: typeof import('../src/models/Coupon').default;
  let CouponRedemption: typeof import('../src/models/CouponRedemption').default;
  let svc: typeof import('../src/services/payments/couponService');
  const wsA = new mongoose.Types.ObjectId();
  const wsB = new mongoose.Types.ObjectId();
  const wsC = new mongoose.Types.ObjectId();

  before(async () => {
    await mongoose.connect(MONGO!);
    Coupon = (await import('../src/models/Coupon')).default;
    CouponRedemption = (await import('../src/models/CouponRedemption')).default;
    svc = await import('../src/services/payments/couponService');
    await Promise.all([Coupon.init(), CouponRedemption.init()]);
  });
  after(async () => {
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  const ctx = (workspaceId: mongoose.Types.ObjectId) => ({ workspaceId, billingType: 'prepaid' as const, currency: 'INR' as const });
  const reserve = (coupon: any, workspaceId: mongoose.Types.ObjectId) =>
    svc.reserveCoupon({ coupon, workspaceId, billingType: 'prepaid', discountMinor: 100_00, currency: 'INR' });

  test('The last use can only be held once; release gives it back; redeem moves held → used', async () => {
    const c = await Coupon.create({ code: 'LASTONE', type: 'percent', value: 10, appliesTo: 'both', maxRedemptions: 1 });
    const rA = await reserve(c, wsA);
    await assert.rejects(svc.findUsableCoupon('LASTONE', ctx(wsB)), /fully used/);
    await assert.rejects(reserve(c, wsB), (e: any) => e.code === 'COUPON_EXHAUSTED');
    // A retries its own checkout: same hold, no second use taken.
    await svc.findUsableCoupon('LASTONE', ctx(wsA));
    const again = await reserve(c, wsA);
    assert.equal(String(again._id), String(rA._id));
    assert.equal((await Coupon.findById(c._id))!.heldCount, 1);

    assert.equal(await svc.releaseCoupon(rA._id, 'test'), true);
    assert.equal((await Coupon.findById(c._id))!.heldCount, 0);
    const rB = await reserve(c, wsB);
    assert.equal(await svc.redeemCoupon(rB._id, { discountMinor: 100_00 }), true);
    const after1 = (await Coupon.findById(c._id))!;
    assert.equal(after1.heldCount, 0);
    assert.equal(after1.redemptionCount, 1);
    assert.equal(await svc.redeemCoupon(rB._id, {}), false, 'redeem is idempotent');
    await assert.rejects(svc.findUsableCoupon('LASTONE', ctx(wsB)), (e: any) => e.code === 'COUPON_ALREADY_USED');
  });

  test('Concurrent reservations for the last use: exactly one wins', async () => {
    const c = await Coupon.create({ code: 'RACE', type: 'percent', value: 10, appliesTo: 'both', maxRedemptions: 1 });
    const results = await Promise.allSettled([reserve(c, wsA), reserve(c, wsB), reserve(c, wsC)]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal((await Coupon.findById(c._id))!.heldCount, 1);
  });

  test('Once per workspace: a redeemed coupon cannot be reserved again', async () => {
    const c = await Coupon.create({ code: 'ONCE', type: 'fixed', value: 200_00, currency: 'INR', appliesTo: 'both' });
    const r = await reserve(c, wsA);
    await svc.redeemCoupon(r._id, {});
    await assert.rejects(reserve(c, wsA), (e: any) => e.code === 'COUPON_ALREADY_USED');
    assert.equal((await Coupon.findById(c._id))!.heldCount, 0, 'the failed attempt gave its hold back');
  });

  test('Stale reservations (> 48 h, no plan, no open order) are released; recount repairs counters', async () => {
    const c = await Coupon.create({ code: 'STALE', type: 'percent', value: 5, appliesTo: 'both' });
    const r = await reserve(c, wsA);
    await CouponRedemption.collection.updateOne({ _id: r._id }, { $set: { updatedAt: new Date(Date.now() - 49 * 3_600_000) } });
    assert.equal(await svc.releaseStaleReservations(), 1);
    const row = await CouponRedemption.findById(r._id);
    assert.equal(row!.status, 'released');
    assert.equal(row!.releaseReason, 'stale');
    await Coupon.updateOne({ _id: c._id }, { $set: { heldCount: 7, redemptionCount: 3 } });
    assert.deepEqual(await svc.recountCoupon(c._id), { heldCount: 0, redemptionCount: 0 });
    assert.equal(await svc.couponInUse(c._id), false);
  });

  test('Validity: inactive, not started, expired, wrong billing type, wrong currency', async () => {
    const past = new Date(Date.now() - 86_400_000);
    const future = new Date(Date.now() + 86_400_000);
    await Coupon.create([
      { code: 'OFF', type: 'percent', value: 5, appliesTo: 'both', isActive: false },
      { code: 'SOON', type: 'percent', value: 5, appliesTo: 'both', validFrom: future },
      { code: 'GONE', type: 'percent', value: 5, appliesTo: 'both', validUntil: past },
      { code: 'MONTHONLY', type: 'percent', value: 5, appliesTo: 'monthly' },
      { code: 'USDONLY', type: 'fixed', value: 5_00, currency: 'USD', appliesTo: 'both' },
    ]);
    const codeOf = async (code: string) => { try { await svc.findUsableCoupon(code, ctx(wsC)); return 'ok'; } catch (e: any) { return e.code; } };
    assert.equal(await codeOf('OFF'), 'COUPON_INACTIVE');
    assert.equal(await codeOf('SOON'), 'COUPON_NOT_STARTED');
    assert.equal(await codeOf('GONE'), 'COUPON_EXPIRED');
    assert.equal(await codeOf('MONTHONLY'), 'COUPON_NOT_FOR_BILLING_TYPE');
    assert.equal(await codeOf('USDONLY'), 'COUPON_CURRENCY');
    assert.equal(await codeOf('NOSUCH'), 'COUPON_NOT_FOUND');
  });
});
