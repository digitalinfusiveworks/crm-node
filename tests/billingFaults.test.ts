/**
 * BILLING_FAULT_FIXES: pure-function tests for the billing faults (F01–F11).
 * No database — these run with `npm run test:node`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IPriceSnapshot } from '../src/models/Subscription';
import { applyReprice, composeNext, customerChange, splitPending, migrateLegacyReprice, repriceFromSnapshot, pendingCouponDiscount, carryCoupon } from '../src/services/payments/repricing';
import { monthlyChargeFor, couponDiscount } from '../src/services/payments/pricing';
import { addInterval, prepaidTermStart } from '../src/services/payments/proration';
import { isIndia, supplyTypeFor, gstinStateCode } from '../src/services/payments/tax';
import { normaliseCountry } from '../src/utils/countries';
import { codeForName } from '../src/utils/gstStates';
import { resolveBuyerGeo } from '../src/utils/buyerGeo';
import { renewalDefaults } from '../src/services/payments/prepaidService';
import { totalPaidForTerm } from '../src/services/payments/subscriptionService';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** A monthly snapshot: seats × seat price + tier + modules, GST (Indian buyer). */
function snap(over: Partial<IPriceSnapshot> & { seats?: number; seatPriceMinor?: number } = {}): IPriceSnapshot {
  const seats = over.seats ?? 10;
  const seatPriceMinor = over.seatPriceMinor ?? 50000;
  const tierMonthlyMinor = over.tierMonthlyMinor ?? 0;
  const modules = over.modules ?? [{ key: 'crm', monthlyMinor: 99800 }];
  const monthlyMinor = seats * seatPriceMinor + tierMonthlyMinor + modules.reduce((s, m) => s + m.monthlyMinor, 0);
  const tax = Math.round((monthlyMinor * 18) / 100);
  return {
    currency: 'INR', seats, seatPriceMinor, seatVersion: 1, tierCode: 'base' as any, tierMonthlyMinor, modules, monthlyMinor, termMonths: 1,
    grossMinor: monthlyMinor, discountMinor: 0, taxableMinor: monthlyMinor, taxMinor: tax, totalMinor: monthlyMinor + tax, gst: true, ...over,
  } as IPriceSnapshot;
}

const REPRICE_AT = d('2027-01-10');
const DUE = d('2027-01-20');

// ─── F01 / F02: a reprice is its own slot ──────────────────────────────────

test('F01 applyReprice replaces the listed unit prices and recalculates the monthly subtotal and tax', () => {
  const s = snap({ seats: 10, seatPriceMinor: 50000, modules: [{ key: 'crm', monthlyMinor: 99800 }, { key: 'hrms', monthlyMinor: 70000 }] });
  const r = applyReprice(s, { seatPriceMinor: 60000, tierPrices: [], modulePrices: [{ key: 'crm', monthlyMinor: 120000 }], effectiveAt: REPRICE_AT });
  assert.equal(r.seats, 10, 'seat count never changes');
  assert.equal(r.seatPriceMinor, 60000);
  assert.equal(r.modules.find((m) => m.key === 'crm')!.monthlyMinor, 120000);
  assert.equal(r.modules.find((m) => m.key === 'hrms')!.monthlyMinor, 70000, 'items not listed keep their price');
  assert.equal(r.monthlyMinor, 10 * 60000 + 120000 + 70000);
  assert.equal(r.taxMinor, Math.round((r.monthlyMinor * 18) / 100));
  assert.equal(r.totalMinor, r.monthlyMinor + r.taxMinor);
  assert.equal(r.listMonthlyMinor, undefined);
});

test('F01 a reprice does nothing before it is due, and applies on top of the current plan when due', () => {
  const current = snap();
  const reprice = repriceFromSnapshot(snap({ seatPriceMinor: 65000 }), REPRICE_AT, 'superadmin:1');
  const early = composeNext({ current, reprice, due: d('2026-12-01') });
  assert.equal(early.repriceApplied, false);
  assert.equal(early.snapshot.monthlyMinor, current.monthlyMinor);
  const later = composeNext({ current, reprice, due: DUE });
  assert.equal(later.repriceApplied, true);
  assert.equal(later.changeApplied, false);
  assert.equal(later.snapshot.seatPriceMinor, 65000);
});

test('F02 reprice + downgrade (either order) charges the downgraded plan at the NEW prices', () => {
  const current = snap({ seats: 10, seatPriceMinor: 50000, modules: [{ key: 'crm', monthlyMinor: 99800 }, { key: 'hrms', monthlyMinor: 70000 }] });
  // The customer's downgrade is built from the current snapshot at the prices they pay today.
  const downgrade = snap({ seats: 4, seatPriceMinor: 50000, modules: [{ key: 'crm', monthlyMinor: 99800 }] });
  const reprice = { seatPriceMinor: 60000, tierPrices: [], modulePrices: [{ key: 'crm', monthlyMinor: 110000 }, { key: 'hrms', monthlyMinor: 80000 }], effectiveAt: REPRICE_AT };
  const change = { planCode: 'base', reason: 'downgrade', snapshot: downgrade, effectiveAt: d('2027-01-15') };

  // Both slots are held side by side, so the order they were written in cannot matter.
  const a = composeNext({ current, change, reprice, due: DUE });
  assert.equal(a.changeApplied, true);
  assert.equal(a.repriceApplied, true);
  assert.equal(a.snapshot.seats, 4);
  assert.deepEqual(a.snapshot.modules.map((m) => m.key), ['crm']);
  assert.equal(a.snapshot.monthlyMinor, 4 * 60000 + 110000, 'downgraded plan, new prices');
  // The customer's change alone is untouched by the reprice slot.
  assert.equal(customerChange(change)!.snapshot, downgrade);
});

test('F02 reprice then an immediate upgrade: the new price still applies from its date; an added module keeps its price', () => {
  const current = snap({ seats: 5, seatPriceMinor: 50000, modules: [{ key: 'crm', monthlyMinor: 99800 }] });
  const upgraded = snap({ seats: 5, seatPriceMinor: 50000, modules: [{ key: 'crm', monthlyMinor: 99800 }, { key: 'hrms', monthlyMinor: 72000 }] });
  const reprice = { seatPriceMinor: 58000, tierPrices: [], modulePrices: [{ key: 'crm', monthlyMinor: 105000 }], effectiveAt: REPRICE_AT };
  const r = composeNext({ current: upgraded, reprice, due: DUE });
  assert.equal(r.snapshot.seatPriceMinor, 58000);
  assert.equal(r.snapshot.modules.find((m) => m.key === 'crm')!.monthlyMinor, 105000);
  assert.equal(r.snapshot.modules.find((m) => m.key === 'hrms')!.monthlyMinor, 72000, 'not in the notice → unchanged');
});

test('F01 the customer cannot cancel a reprice: it is not a "customer change", and a legacy one is read as a reprice', () => {
  assert.equal(customerChange({ reason: 'reprice', effectiveAt: REPRICE_AT, snapshot: snap() }), null);
  assert.notEqual(customerChange({ reason: 'downgrade', effectiveAt: REPRICE_AT, snapshot: snap() }), null);
  const legacy = { pendingChange: { planCode: 'base', reason: 'reprice', snapshot: snap({ seatPriceMinor: 70000 }), effectiveAt: REPRICE_AT }, pendingReprice: null as any };
  const split = splitPending(legacy.pendingChange as any, legacy.pendingReprice);
  assert.equal(split.change, null);
  assert.equal(split.reprice!.seatPriceMinor, 70000);
  // The stored-row migration moves it into its own slot.
  assert.equal(migrateLegacyReprice(legacy), true);
  assert.equal(legacy.pendingChange, null);
  assert.equal(legacy.pendingReprice.seatPriceMinor, 70000);
  assert.equal(migrateLegacyReprice(legacy), false, 'idempotent');
});

// ─── F06: a monthly percent coupon follows the plan that is charged ─────────

test('F06 50% coupon taken on a big plan, downgraded in trial to 1 seat + CRM: first charge is ₹749 + GST = ₹883.82, not ₹0', () => {
  // Checkout: 100 seats + CRM, 50% coupon. The snapshot carries the coupon's TERMS.
  const big = snap({ seats: 100, seatPriceMinor: 50000, modules: [{ key: 'crm', monthlyMinor: 99800 }], couponCode: 'HALF', couponType: 'percent', couponValue: 50 } as any);
  big.discountMinor = couponDiscount(big.monthlyMinor, { code: 'HALF', type: 'percent', value: 50 });
  assert.equal(big.discountMinor, Math.round(big.monthlyMinor / 2));
  // In the trial the customer changes to 1 seat + CRM (sample total ₹1,498 = 49,800 + 99,800).
  const small = snap({ seats: 1, seatPriceMinor: 50000, modules: [{ key: 'crm', monthlyMinor: 99800 }] });
  assert.equal(small.monthlyMinor, 149800);
  const carried = carryCoupon(big, small);
  assert.equal(carried.discountMinor, 74900);
  const first = monthlyChargeFor(carried.monthlyMinor, true, pendingCouponDiscount(carried));
  assert.equal(first.taxableMinor, 74900);
  assert.equal(first.totalMinor, 88382, '₹749 + 18% GST = ₹883.82');
  // The old behaviour: the frozen amount from the 100-seat plan swallows the whole month.
  const frozen = monthlyChargeFor(small.monthlyMinor, true, big.discountMinor);
  assert.equal(frozen.totalMinor, 0);
});

test('F06 a coupon with terms follows a reprice; a fixed coupon stays fixed; a legacy snapshot keeps its stored amount, capped', () => {
  const s = { ...snap({ seats: 2, seatPriceMinor: 50000, modules: [] }), couponCode: 'P20', couponType: 'percent' as const, couponValue: 20 };
  s.discountMinor = pendingCouponDiscount(s);
  const r = applyReprice(s, { seatPriceMinor: 100000, tierPrices: [], modulePrices: [], effectiveAt: REPRICE_AT });
  assert.equal(r.discountMinor, 40000, '20% of the new ₹2,000');
  const fixed = { ...snap({ seats: 1, seatPriceMinor: 50000, modules: [] }), couponCode: 'F', couponType: 'fixed' as const, couponValue: 90000 };
  assert.equal(pendingCouponDiscount(fixed), 50000, 'never more than the charge');
  const legacy = { ...snap({ seats: 1, seatPriceMinor: 50000, modules: [] }), couponCode: 'OLD', discountMinor: 123456 };
  assert.equal(pendingCouponDiscount(legacy), 50000);
});

// ─── F04: no free days when renewing prepaid in grace ──────────────────────

test('F04 a term that ended 1 Mar and is renewed on 7 Mar (in grace) starts 1 Mar', () => {
  const live = { status: 'past_due', billingType: 'prepaid', currentPeriodEnd: d('2027-03-01') };
  const r = prepaidTermStart(live, d('2027-03-07'));
  assert.equal(r.start.toISOString(), d('2027-03-01').toISOString());
  assert.equal(r.status, 'active');
  assert.equal(addInterval(r.start, 'month', 12).toISOString(), d('2028-03-01').toISOString());
});

test('F04 a past-due MONTHLY plan switching to prepaid also starts where the unpaid period began', () => {
  const r = prepaidTermStart({ status: 'past_due', billingType: 'recurring', currentPeriodEnd: d('2027-03-01') }, d('2027-03-05'));
  assert.equal(r.start.toISOString(), d('2027-03-01').toISOString());
});

test('F04 after expiry, trial or nothing live, the term starts on the payment date; a running paid term books the next one', () => {
  const pay = d('2027-03-20');
  assert.equal(prepaidTermStart(null, pay).start.toISOString(), pay.toISOString());
  assert.equal(prepaidTermStart({ status: 'trialing', currentPeriodEnd: d('2027-03-25') }, pay).start.toISOString(), pay.toISOString());
  assert.equal(prepaidTermStart({ status: 'expired', currentPeriodEnd: d('2027-03-01') }, pay).start.toISOString(), pay.toISOString());
  const running = prepaidTermStart({ status: 'active', billingType: 'prepaid', currentPeriodEnd: d('2027-06-01') }, pay);
  assert.equal(running.start.toISOString(), d('2027-06-01').toISOString());
  assert.equal(running.status, 'scheduled');
});

// ─── F10: the billing day does not drift ────────────────────────────────────

test('F10 anchor 31 gives 31 Jan → 28 Feb → 31 Mar → 30 Apr; leap years give 29 Feb', () => {
  let t = d('2027-01-31');
  const out: string[] = [];
  for (let i = 0; i < 3; i++) { t = addInterval(t, 'month', 1, 31); out.push(t.toISOString().slice(0, 10)); }
  assert.deepEqual(out, ['2027-02-28', '2027-03-31', '2027-04-30']);
  assert.equal(addInterval(d('2028-01-31'), 'month', 1, 31).toISOString().slice(0, 10), '2028-02-29');
  // Without an anchor the day drifts (the fault): 31 Jan → 28 Feb → 28 Mar.
  const drift = addInterval(addInterval(d('2027-01-31'), 'month', 1), 'month', 1);
  assert.equal(drift.toISOString().slice(0, 10), '2027-03-28');
});

test('F10 a normal day, year steps and December roll-over keep working', () => {
  assert.equal(addInterval(d('2027-01-15'), 'month', 1, 15).toISOString().slice(0, 10), '2027-02-15');
  assert.equal(addInterval(d('2027-12-31'), 'month', 2, 31).toISOString().slice(0, 10), '2028-02-29');
  assert.equal(addInterval(d('2028-02-29'), 'year', 1).toISOString().slice(0, 10), '2029-02-28');
  assert.equal(addInterval(d('2027-03-01'), 'month', 12, 1).toISOString().slice(0, 10), '2028-03-01');
});

// ─── F07: country matching ──────────────────────────────────────────────────

test('F07 countries are normalised to ISO codes; unknown or misspelt ones are refused', () => {
  for (const v of ['IN', 'in', 'India', 'india', 'Republic of India', 'Bharat', 'IND']) assert.equal(normaliseCountry(v)?.code, 'IN', v);
  assert.equal(normaliseCountry('United States')?.code, 'US');
  assert.equal(normaliseCountry('USA')?.code, 'US');
  assert.equal(normaliseCountry('Indai'), null);
  assert.equal(normaliseCountry('Narnia'), null);
  assert.equal(normaliseCountry(''), null);
  assert.equal(normaliseCountry(undefined), null);
  const touched = { country: true, state: false, stateCode: false };
  const bad = resolveBuyerGeo({ country: 'Indai' }, null, touched);
  assert.equal(bad.ok, false);
  assert.equal((bad as any).code, 'INVALID_COUNTRY');
  assert.equal((resolveBuyerGeo({ country: 'Republic of India', state: 'Haryana' }, null, touched) as any).country, 'IN');
});

test('F07 isIndia and the tax rule agree: "Republic of India" is India (IGST/CGST), a typo is not', () => {
  assert.equal(isIndia('Republic of India'), true);
  assert.equal(isIndia('IN'), true);
  assert.equal(isIndia('Indai'), false);
  assert.equal(isIndia('United States'), false);
  assert.equal(supplyTypeFor('06', { country: 'Republic of India', state: 'Delhi' }), 'inter');
  assert.equal(supplyTypeFor('06', { country: 'US' }), 'export');
});

// ─── F08: CGST + SGST or IGST ───────────────────────────────────────────────

test('F08 seller code 06, buyer state Haryana, no GSTIN → CGST + SGST; change the state to Delhi → IGST', () => {
  const touched = { country: true, state: true, stateCode: false };
  const haryana = resolveBuyerGeo({ country: 'India', state: 'Haryana' }, null, touched);
  assert.ok(haryana.ok);
  assert.equal((haryana as any).stateCode, '06');
  assert.equal(supplyTypeFor('06', { country: (haryana as any).country, stateCode: (haryana as any).stateCode }), 'intra');
  // Even with only the name stored (older rows), the split is right.
  assert.equal(supplyTypeFor('06', { country: 'India', state: 'Haryana' }), 'intra');
  const delhi = resolveBuyerGeo({ country: 'India', state: 'Delhi', stateCode: '06' }, null, touched);
  assert.ok(delhi.ok);
  assert.equal((delhi as any).stateCode, '07', 'the old code is not kept after the state changes');
  assert.equal(supplyTypeFor('06', { country: 'IN', stateCode: (delhi as any).stateCode }), 'inter');
});

test('F08 a GSTIN decides the state; a conflicting state is refused; an unknown state is refused; non-India keeps no state code', () => {
  const gstin = '06ABCDE1234F1Z5';
  assert.equal(gstinStateCode(gstin), '06');
  const ok = resolveBuyerGeo({ country: 'IN', state: 'Haryana', gstin }, '06', { country: false, state: true, stateCode: false });
  assert.ok(ok.ok && ok.stateCode === '06');
  const clash = resolveBuyerGeo({ country: 'IN', state: 'Delhi', gstin }, '06', { country: false, state: true, stateCode: false });
  assert.equal(clash.ok, false);
  const unknown = resolveBuyerGeo({ country: 'IN', state: 'Atlantis' }, null, { country: false, state: true, stateCode: false });
  assert.equal(unknown.ok, false);
  assert.equal((unknown as any).code, 'INVALID_STATE');
  const abroad = resolveBuyerGeo({ country: 'US', state: 'California', stateCode: '06' }, null, { country: true, state: true, stateCode: true });
  assert.ok(abroad.ok);
  assert.equal((abroad as any).stateCode, undefined);
  assert.equal(codeForName('Dadra and Nagar Haveli and Daman and Diu'), '26');
  assert.equal(codeForName('Orissa'), '21');
});

// ─── F05: a prepaid renewal keeps the scheduled downgrade ───────────────────

test('F05 a renewal that leaves out the plan takes the scheduled downgrade, else the current plan; sent fields are never overridden', () => {
  const current = snap({ seats: 10, modules: [{ key: 'crm', monthlyMinor: 1 }, { key: 'hrms', monthlyMinor: 1 }] });
  const downgrade = snap({ seats: 4, modules: [{ key: 'crm', monthlyMinor: 1 }] });
  const live = { billingType: 'prepaid', priceSnapshot: current, pendingChange: { planCode: 'base', reason: 'downgrade', snapshot: downgrade, effectiveAt: d('2027-06-01') } };
  const a = renewalDefaults(live, { modules: undefined, seats: undefined } as any);
  assert.deepEqual(a.input.modules, ['crm']);
  assert.equal(a.input.seats, 4);
  assert.equal(a.fromScheduledChange, true);
  const b = renewalDefaults({ ...live, pendingChange: null }, { modules: undefined, seats: undefined } as any);
  assert.deepEqual(b.input.modules, ['crm', 'hrms']);
  assert.equal(b.input.seats, 10);
  assert.equal(b.fromScheduledChange, false);
  const c = renewalDefaults(live, { modules: ['crm', 'hrms'], seats: 7 } as any);
  assert.deepEqual(c.input.modules, ['crm', 'hrms']);
  assert.equal(c.input.seats, 7);
  // A platform reprice is not "the customer's scheduled change".
  const d2 = renewalDefaults({ ...live, pendingChange: { ...live.pendingChange, reason: 'reprice' } }, { modules: undefined } as any);
  assert.equal(d2.fromScheduledChange, false);
  // Monthly → prepaid is a fresh purchase: nothing is filled in.
  assert.equal(renewalDefaults({ ...live, billingType: 'recurring' }, { modules: undefined } as any).input.modules, undefined);
});

// ─── F11: what was paid for a prepaid term ──────────────────────────────────

test('F11 total paid for a term = the original payment + every change payment', () => {
  assert.equal(totalPaidForTerm({ totalMinor: 2_684_736 }, [{ totalMinor: 118_000 }, { totalMinor: 59_000 }]), 2_861_736);
  assert.equal(totalPaidForTerm({ totalMinor: 100 }, undefined), 100);
  assert.equal(totalPaidForTerm(null, []), 0);
});
