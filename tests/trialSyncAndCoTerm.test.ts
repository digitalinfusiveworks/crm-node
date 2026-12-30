/** Free-trial settings reach running trials; no separate-term purchase while a plan runs. Lookups are stubbed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import Subscription from '../src/models/Subscription';
import PricingSettings from '../src/models/PricingSettings';
import User from '../src/models/User';
import Plan from '../src/models/Plan';
import BillingModule from '../src/models/BillingModule';
import ExtraPurchase from '../src/models/ExtraPurchase';
import TeamMember from '../src/models/TeamMember';
import UsageAddOn from '../src/models/UsageAddOn';
import { invalidatePricingSettings } from '../src/services/payments/pricingSettings';
import { syncRunningTrials } from '../src/services/payments/trialService';
import { separatePurchaseBlock } from '../src/services/payments/extraPurchaseService';
import { proratedIncrease } from '../src/services/payments/pricing';
import { remainingFraction } from '../src/services/payments/proration';

async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([o, k]) => o[k]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { await fn(); } finally { stubs.forEach(([o, k], i) => { o[k] = originals[i]; }); }
}

const chain = (rows: any) => { const c: any = { select: () => c, sort: () => c, lean: async () => rows, then: (r: any) => Promise.resolve(rows).then(r) }; return c; };

test('running trials take the new seats and modules, keep their end date, and unchanged ones are left alone', async () => {
  const end = new Date('2099-01-01');
  let saved = 0;
  const make = (seats: number, modules: string[]): any => ({ workspaceId: '64b64c4f8f1b2c0012345678', status: 'trialing', seats, modules, trialEnd: end, history: [], save: async () => { saved += 1; } });
  const old = make(10, ['crm', 'projects']);
  const current = make(6, ['crm']);
  let query: any;
  await withStubs([
    [PricingSettings, 'findOne', async () => ({ key: 'global', minSeats: 1, maxSeats: 500, freeTrial: { seats: 6, modules: ['crm'] } })],
    [Subscription, 'find', (q: any) => { if (q.isExtra) return chain([]); query = q; return chain([old, current]); }],
    [Subscription, 'findOne', () => ({ sort: async () => null })],
    [Plan, 'find', () => chain([])],
    [BillingModule, 'find', () => chain([])],
    [ExtraPurchase, 'find', () => chain([])],
    [UsageAddOn, 'find', () => chain([])],
    [User, 'updateOne', async () => ({})],
    [TeamMember, 'countDocuments', async () => 2],
  ], async () => {
    invalidatePricingSettings();
    assert.equal(await syncRunningTrials('test'), 1);
  });
  assert.equal(query.cardlessTrial, true);
  assert.equal(query.status, 'trialing');
  assert.equal(old.seats, 6);
  assert.deepEqual(old.modules, ['crm']);
  assert.equal(old.trialEnd, end);
  assert.equal(saved, 1);
  invalidatePricingSettings();
});

test('a trial is never cut below the people who already hold a seat', async () => {
  const end = new Date('2099-01-01');
  const big: any = { workspaceId: '64b64c4f8f1b2c0012345678', status: 'trialing', seats: 15, modules: ['crm'], trialEnd: end, history: [], save: async () => {} };
  await withStubs([
    [PricingSettings, 'findOne', async () => ({ key: 'global', minSeats: 1, maxSeats: 500, freeTrial: { seats: 10, modules: ['crm'] } })],
    [Subscription, 'find', (q: any) => (q.isExtra ? chain([]) : chain([big]))],
    [Subscription, 'findOne', () => ({ sort: async () => null })],
    [Plan, 'find', () => chain([])],
    [BillingModule, 'find', () => chain([])],
    [ExtraPurchase, 'find', () => chain([])],
    [UsageAddOn, 'find', () => chain([])],
    [User, 'updateOne', async () => ({})],
    [TeamMember, 'countDocuments', async () => 11], // 12 people hold a seat (owner + 11)
  ], async () => {
    invalidatePricingSettings();
    await syncRunningTrials('test');
  });
  assert.equal(big.seats, 12); // not 10: the 11th and 12th person would be locked out
  invalidatePricingSettings();
});

test('a running plan blocks a separate-term purchase; without one nothing is blocked here', async () => {
  await withStubs([[Subscription, 'findOne', () => ({ sort: async () => ({ status: 'active' }) })]], async () => {
    assert.equal((await separatePurchaseBlock('ws'))?.code, 'USE_PLAN_UPGRADE');
  });
  await withStubs([[Subscription, 'findOne', () => ({ sort: async () => null })]], async () => {
    assert.equal(await separatePurchaseBlock('ws'), null);
  });
});

test('5 more seats half way through a month cost half a month of 5 seats', () => {
  const f = remainingFraction(new Date('2026-11-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'), new Date('2026-11-16T00:00:00Z'));
  assert.equal(f, 0.5);
  assert.equal(proratedIncrease(100_000, 150_000, 1, f), 25_000);
});
