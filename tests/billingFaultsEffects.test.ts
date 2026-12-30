/**
 * BILLING_FAULT_FIXES: what a captured payment does to a subscription (F01 / F02 / F03 / F11), with the
 * Subscription lookup faked so no database is needed. Run with `npm run test:node`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Subscription from '../src/models/Subscription';
import { applyPaymentEffect } from '../src/services/payments/paymentEffects';
import { NeedsReviewError } from '../src/services/payments/tx';
import type { IPriceSnapshot } from '../src/models/Subscription';
import { repriceFromSnapshot } from '../src/services/payments/repricing';

async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([o, k]) => o[k]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { await fn(); } finally { stubs.forEach(([o, k], i) => { o[k] = originals[i]; }); }
}

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

function snap(seats: number, seatPriceMinor: number, modules = [{ key: 'crm', monthlyMinor: 99800 }]): IPriceSnapshot {
  const monthlyMinor = seats * seatPriceMinor + modules.reduce((s, m) => s + m.monthlyMinor, 0);
  const taxMinor = Math.round((monthlyMinor * 18) / 100);
  return { currency: 'INR', seats, seatPriceMinor, tierCode: 'base' as any, tierMonthlyMinor: 0, modules, monthlyMinor, termMonths: 1, grossMinor: monthlyMinor, discountMinor: 0, taxableMinor: monthlyMinor, taxMinor, totalMinor: monthlyMinor + taxMinor, gst: true } as IPriceSnapshot;
}

function fakeSub(over: Record<string, any> = {}) {
  const s: any = {
    _id: 'sub1', workspaceId: 'ws1', status: 'active', billingType: 'recurring', engine: 'ours', planCode: 'base', paidCount: 3, currency: 'INR',
    currentPeriodStart: d('2027-01-01'), currentPeriodEnd: d('2027-02-01'), nextChargeAt: d('2027-02-01'), retryCount: 0,
    history: [], modules: ['crm'], remindersSent: [], cancelAtPeriodEnd: false, ...over,
  };
  s.markModified = () => undefined;
  s.save = async () => s;
  return s;
}

const stubSub = (sub: any): Array<[any, string, any]> => [
  [Subscription, 'findById', () => ({ session: async () => sub })],
  [Subscription, 'exists', () => ({ session: async () => null })],
];

function charge(sub: any, meta: Record<string, any>, over: Record<string, any> = {}) {
  return applyPaymentEffect({
    workspaceId: 'ws1', gateway: 'razorpay', purpose: 'recurring_charge', subscriptionId: 'sub1', actor: 'test', paymentIndex: 5, paidAt: d('2027-02-01'),
    payment: { paymentId: 'pay_1', status: 'succeeded', amountMinor: 1, currency: 'INR' },
    intent: { subscriptionId: 'sub1', metadata: meta, amountMinor: 1, taxMinor: 0, totalMinor: 1, currency: 'INR' },
    ...over,
  } as any);
}

test('F01 a charge that applies only the reprice clears the reprice and KEEPS a customer downgrade that is not due yet', async () => {
  const current = snap(10, 50000);
  const later = snap(4, 50000);
  const repriced = snap(10, 60000);
  const pendingChange = { planCode: 'base', reason: 'downgrade', snapshot: later, effectiveAt: d('2027-06-01') };
  const sub = fakeSub({ priceSnapshot: current, pendingChange, pendingReprice: repriceFromSnapshot(repriced, d('2027-01-15')) });
  await withStubs(stubSub(sub), async () => {
    await charge(sub, { snapshotAfter: repriced, changeApplied: false, repriceApplied: true, periodStart: d('2027-02-01'), periodEnd: d('2027-03-01') });
  });
  assert.equal(sub.pendingReprice, null, 'applied → cleared');
  assert.equal(sub.pendingChange, pendingChange, "the customer's own scheduled change is untouched");
  assert.equal(sub.priceSnapshot.seatPriceMinor, 60000);
});

test('F02 a charge that applies only the downgrade clears the downgrade and KEEPS a reprice that is not due yet', async () => {
  const downgrade = snap(4, 50000);
  const pendingReprice = repriceFromSnapshot(snap(10, 70000), d('2027-09-01'));
  const sub = fakeSub({ priceSnapshot: snap(10, 50000), pendingChange: { planCode: 'base', reason: 'downgrade', snapshot: downgrade, effectiveAt: d('2027-02-01') }, pendingReprice });
  await withStubs(stubSub(sub), async () => {
    await charge(sub, { snapshotAfter: downgrade, changeApplied: true, repriceApplied: false, periodStart: d('2027-02-01'), periodEnd: d('2027-03-01') });
  });
  assert.equal(sub.pendingChange, null);
  assert.equal(sub.pendingReprice, pendingReprice);
  assert.equal(sub.seats, 4);
});

test('F01 a charge raised before the flags existed still clears the customer change, as before', async () => {
  const downgrade = snap(4, 50000);
  const sub = fakeSub({ priceSnapshot: snap(10, 50000), pendingChange: { planCode: 'base', reason: 'downgrade', snapshot: downgrade, effectiveAt: d('2027-02-01') } });
  await withStubs(stubSub(sub), async () => { await charge(sub, { snapshotAfter: downgrade, periodStart: d('2027-02-01'), periodEnd: d('2027-03-01') }); });
  assert.equal(sub.pendingChange, null);
});

test('F10 the first paid period sets the billing day once, and the period end follows that day', async () => {
  const sub = fakeSub({ paidCount: 0, status: 'trialing', trialEnd: d('2027-01-31'), currentPeriodEnd: undefined, currentPeriodStart: undefined, priceSnapshot: snap(1, 50000) });
  await withStubs(stubSub(sub), async () => { await charge(sub, { periodStart: d('2027-01-31') }, { paidAt: d('2027-01-31') }); });
  assert.equal(sub.billingAnchorDay, 31);
  assert.equal(sub.currentPeriodEnd.toISOString().slice(0, 10), '2027-02-28');
  // The next period starts 28 Feb but still ends on the 31st.
  const next = fakeSub({ ...sub, history: [], save: sub.save, markModified: sub.markModified });
  await withStubs(stubSub(next), async () => { await charge(next, { periodStart: d('2027-02-28') }, { paidAt: d('2027-02-28') }); });
  assert.equal(next.currentPeriodEnd.toISOString().slice(0, 10), '2027-03-31');
});

// ─── F03: a gateway-run (PayPal) subscription ──────────────────────────────

function gatewayCharge(sub: any, amountMinor: number) {
  return applyPaymentEffect({
    workspaceId: 'ws1', gateway: 'paypal', purpose: 'subscription_charge', subscriptionId: 'sub1', actor: 'webhook:paypal', paymentIndex: 5, paidAt: d('2027-02-01'),
    payment: { paymentId: 'pp_1', status: 'succeeded', amountMinor, currency: 'INR' },
    intent: null,
  } as any);
}

test('F03 after a downgrade, a charge at the OLD amount is held for review and the plan is NOT reduced', async () => {
  const downgrade = snap(1, 50000);
  const sub = fakeSub({ engine: 'gateway', gateway: 'paypal', gatewaySubscriptionId: 'I-1', interval: 'month', priceSnapshot: snap(10, 50000), totalMinor: snap(10, 50000).totalMinor, pendingChange: { planCode: 'base', reason: 'downgrade', snapshot: downgrade, effectiveAt: d('2027-02-01') } });
  await withStubs(stubSub(sub), async () => {
    await assert.rejects(gatewayCharge(sub, snap(10, 50000).totalMinor), (e: any) => e instanceof NeedsReviewError);
  });
  assert.equal(sub.seats, undefined, 'plan not reduced');
  assert.ok(sub.pendingChange, 'the scheduled change is still pending');
});

test('F03 once auto-pay is authorised at the new amount, that charge is accepted and the plan AND its totals change', async () => {
  const downgrade = snap(1, 50000);
  const sub = fakeSub({ engine: 'gateway', gateway: 'paypal', gatewaySubscriptionId: 'I-2', interval: 'month', priceSnapshot: snap(10, 50000), totalMinor: snap(10, 50000).totalMinor, pendingChange: { planCode: 'base', reason: 'downgrade', snapshot: downgrade, effectiveAt: d('2027-02-01') } });
  await withStubs(stubSub(sub), async () => { await gatewayCharge(sub, downgrade.totalMinor); });
  assert.equal(sub.pendingChange, null);
  assert.equal(sub.seats, 1);
  assert.equal(sub.totalMinor, downgrade.totalMinor, 'the per-period total now matches what is charged');
});

test('F03 with a change pending but NOT due, the current amount is still the one expected; any other amount is held', async () => {
  const sub = fakeSub({ engine: 'gateway', gateway: 'paypal', gatewaySubscriptionId: 'I-3', interval: 'month', priceSnapshot: snap(10, 50000), totalMinor: snap(10, 50000).totalMinor, pendingChange: { planCode: 'base', reason: 'downgrade', snapshot: snap(1, 50000), effectiveAt: d('2027-09-01') } });
  await withStubs(stubSub(sub), async () => {
    await assert.rejects(gatewayCharge(sub, 1234), (e: any) => e instanceof NeedsReviewError);
    await gatewayCharge(sub, snap(10, 50000).totalMinor);
  });
  assert.ok(sub.pendingChange, 'not due, so still pending');
});

// ─── F11: a mid-term change on a prepaid plan ───────────────────────────────

test('F11 a paid change keeps the original purchase and adds an adjustment with its payment', async () => {
  const bought = { ...snap(5, 50000), termMonths: 12, grossMinor: 3_000_000, taxableMinor: 3_000_000, taxMinor: 540_000, totalMinor: 3_540_000 } as IPriceSnapshot;
  const after = snap(8, 50000);
  const sub = fakeSub({ billingType: 'prepaid', termMonths: 12, priceSnapshot: bought, currentPeriodEnd: d('2028-01-01') });
  await withStubs(stubSub(sub), async () => {
    await applyPaymentEffect({
      workspaceId: 'ws1', gateway: 'razorpay', purpose: 'plan_change', subscriptionId: 'sub1', actor: 'test', paymentIndex: 2, paidAt: d('2027-03-01'),
      payment: { paymentId: 'pay_9', status: 'succeeded', amountMinor: 118_000, currency: 'INR' },
      intent: { _id: 'intent9', subscriptionId: 'sub1', metadata: { snapshotAfter: after }, amountMinor: 100_000, taxMinor: 18_000, totalMinor: 118_000, currency: 'INR' },
    } as any);
  });
  assert.equal(sub.purchase.totalMinor, 3_540_000, 'the original purchase is unchanged');
  assert.equal(sub.adjustments.length, 1);
  assert.equal(sub.adjustments[0].totalMinor, 118_000);
  assert.equal(sub.priceSnapshot.seats, 8, 'the snapshot holds the current plan mix');
  assert.equal(sub.purchase.totalMinor + sub.adjustments.reduce((s: number, a: any) => s + a.totalMinor, 0), 3_658_000);
});
