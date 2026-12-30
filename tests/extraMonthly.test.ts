/**
 * Extra MONTHLY purchases: full subscriptions of their own (isExtra) beside the main plan. No database — lookups are stubbed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Subscription from '../src/models/Subscription';
import ExtraPurchase from '../src/models/ExtraPurchase';
import UsageAddOn from '../src/models/UsageAddOn';
import Plan from '../src/models/Plan';
import PricingSettings from '../src/models/PricingSettings';
import BillingModule from '../src/models/BillingModule';
import { invalidateModuleSwitch } from '../src/services/payments/moduleSwitch';
import { liveSubscription, scheduledSubscription, extraSubscription } from '../src/services/payments/subscriptionCommon';
import { getEntitlements } from '../src/services/entitlementService';
import { applyPaymentEffect } from '../src/services/payments/paymentEffects';

async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([o, k]) => o[k]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { await fn(); } finally { stubs.forEach(([o, k], i) => { o[k] = originals[i]; }); }
}
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const chain = (rows: any) => { const c: any = { select: () => c, sort: () => c, lean: async () => rows, then: (res: any) => Promise.resolve(rows).then(res) }; return c; };

test('the main plan is never an extra: liveSubscription and scheduledSubscription skip isExtra rows', async () => {
  const queries: any[] = [];
  await withStubs([[Subscription, 'findOne', (q: any) => { queries.push(q); return { sort: async () => null }; }]], async () => {
    await liveSubscription('ws1');
    await scheduledSubscription('ws1').catch(() => undefined);
  });
  assert.deepEqual(queries[0].isExtra, { $ne: true });
  assert.deepEqual(queries[1].isExtra, { $ne: true });
});

test('an extra is found only by its own id and only for its own workspace', async () => {
  let q: any;
  await withStubs([[Subscription, 'findOne', (x: any) => { q = x; return null; }]], async () => {
    assert.equal(await extraSubscription('ws1', 'not-an-id'), null);
    await extraSubscription('ws1', '64b64c4f8f1b2c0012345678');
  });
  assert.equal(q.isExtra, true);
  assert.equal(q.workspaceId, 'ws1');
});

test('entitlements: main 10 seats + CRM, a prepaid extra (20, CRM + Projects), a monthly extra (5, HRMS) → 35 seats (the owner is one of them), three modules; a monthly extra past grace counts for nothing', async () => {
  const main: any = { _id: 'm1', status: 'active', cancelAtPeriodEnd: false, planCode: 'base', modules: ['crm'], seats: 10, billingType: 'prepaid', engine: 'ours', currentPeriodEnd: d('2099-01-01') };
  const prepaid = [{ seats: 20, modules: ['crm', 'projects'], startsAt: d('2020-01-01'), endsAt: d('2099-01-01'), status: 'active' }];
  const monthly = [
    { seats: 5, modules: ['hrms'], status: 'active' },
    { seats: 50, modules: ['finance'], status: 'past_due', graceEndsAt: d('2020-01-08') },
  ];
  await withStubs([
    [Plan, 'find', () => chain([])],
    [PricingSettings, 'findOne', async () => ({ key: 'global', globalOff: [] })],
    [BillingModule, 'find', () => chain([])],
    [Subscription, 'findOne', () => ({ sort: async () => main })],
    [Subscription, 'find', () => chain(monthly)],
    [ExtraPurchase, 'find', () => chain(prepaid)],
    [UsageAddOn, 'find', () => chain([])],
  ], async () => {
    invalidateModuleSwitch();
    const ent = await getEntitlements('ws-pool', { fresh: true });
    assert.equal(ent.limits.seats, 35);   // 10 + 20 + 5, the owner among them
    assert.equal(ent.seats, 35);
    assert.deepEqual([...ent.modules].sort(), ['crm', 'hrms', 'projects']);
    assert.equal(ent.extraPurchases.count, 2);
    assert.equal(ent.extraPurchases.seats, 25);
    assert.equal(ent.paid, true);
  });
});

test('entitlements: with the main plan ended, a running monthly extra keeps the workspace active on its own seats and modules', async () => {
  await withStubs([
    [Plan, 'find', () => chain([])],
    [PricingSettings, 'findOne', async () => ({ key: 'global', globalOff: [] })],
    [BillingModule, 'find', () => chain([])],
    [Subscription, 'findOne', () => ({ sort: async () => null })],
    [Subscription, 'find', () => chain([{ seats: 5, modules: ['crm'], status: 'active' }])],
    [ExtraPurchase, 'find', () => chain([])],
    [UsageAddOn, 'find', () => chain([])],
  ], async () => {
    invalidateModuleSwitch();
    const ent = await getEntitlements('ws-only-extra', { fresh: true });
    assert.equal(ent.state, 'active');
    assert.equal(ent.limits.seats, 6);          // the owner + 5 extra
    assert.deepEqual(ent.modules, ['crm']);
  });
});

function fakeExtraSub(over: Record<string, any> = {}) {
  const s: any = {
    _id: 'x1', workspaceId: 'ws1', status: 'active', billingType: 'recurring', engine: 'ours', planCode: 'base', paidCount: 0, currency: 'INR', isExtra: true,
    currentPeriodStart: d('2027-01-01'), currentPeriodEnd: d('2027-02-01'), nextChargeAt: d('2027-02-01'), retryCount: 0,
    history: [], modules: ['crm'], remindersSent: [], cancelAtPeriodEnd: false, seats: 5,
    priceSnapshot: { currency: 'INR', seats: 5, seatPriceMinor: 50000, tierCode: 'base', tierMonthlyMinor: 0, modules: [{ key: 'crm', monthlyMinor: 99800 }], monthlyMinor: 349800, termMonths: 1, grossMinor: 349800, discountMinor: 0, taxableMinor: 349800, taxMinor: 62964, totalMinor: 412764, gst: true },
    ...over,
  };
  s.markModified = () => undefined; s.save = async () => s;
  return s;
}

test('the first monthly charge of an extra purchase is not announced to the affiliate partner as a new subscription', async () => {
  const sub = fakeExtraSub();
  await withStubs([
    [Subscription, 'findById', () => ({ session: async () => sub })],
    [Subscription, 'exists', () => ({ session: async () => null })],
  ], async () => {
    const out = await applyPaymentEffect({
      workspaceId: 'ws1', gateway: 'razorpay', purpose: 'recurring_charge', subscriptionId: 'x1', actor: 'test', paymentIndex: 3, paidAt: d('2027-02-01'),
      payment: { paymentId: 'pay_1', status: 'succeeded', amountMinor: 412764, currency: 'INR' },
      intent: { subscriptionId: 'x1', metadata: { periodStart: d('2027-02-01'), periodEnd: d('2027-03-01') }, amountMinor: 349800, taxMinor: 62964, totalMinor: 412764, currency: 'INR' },
    } as any);
    assert.equal(sub.paidCount, 1);
    assert.equal(out.partner.length, 0);
  });
});

test('a late charge on an ENDED extra is accepted even while the main plan is live (extras are independent)', async () => {
  const sub = fakeExtraSub({ status: 'expired', paidCount: 2 });
  let asked: any = null;
  await withStubs([
    [Subscription, 'findById', () => ({ session: async () => sub })],
    [Subscription, 'exists', (q: any) => { asked = q; return { session: async () => ({ _id: 'main' }) }; }],
  ], async () => {
    await applyPaymentEffect({
      workspaceId: 'ws1', gateway: 'razorpay', purpose: 'recurring_charge', subscriptionId: 'x1', actor: 'test', paymentIndex: 4, paidAt: d('2027-02-03'),
      payment: { paymentId: 'pay_2', status: 'succeeded', amountMinor: 412764, currency: 'INR' },
      intent: { subscriptionId: 'x1', metadata: { periodStart: d('2027-02-01'), periodEnd: d('2027-03-01') }, amountMinor: 349800, taxMinor: 62964, totalMinor: 412764, currency: 'INR' },
    } as any);
  });
  assert.equal(asked, null, 'no "another plan is live" check is made for an extra');
});
