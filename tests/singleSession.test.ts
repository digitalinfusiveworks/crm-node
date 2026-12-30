/** One person at a time once a trial or plan has ended, and the trial's own credits. No database: lookups are stubbed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import Subscription from '../src/models/Subscription';
import ExtraPurchase from '../src/models/ExtraPurchase';
import UsageAddOn from '../src/models/UsageAddOn';
import Plan from '../src/models/Plan';
import PricingSettings from '../src/models/PricingSettings';
import BillingModule from '../src/models/BillingModule';
import WorkspaceSession from '../src/models/WorkspaceSession';
import { invalidateModuleSwitch } from '../src/services/payments/moduleSwitch';
import { invalidatePricingSettings, freeTrialOf } from '../src/services/payments/pricingSettings';
import { getEntitlements } from '../src/services/entitlementService';
import { slotDecision, claimSlot, forgetSlots, holderKey, SESSION_IDLE_MS } from '../src/services/singleSession';

async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([o, k]) => o[k]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { await fn(); } finally { stubs.forEach(([o, k], i) => { o[k] = originals[i]; }); }
}
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const chain = (rows: any) => { const c: any = { select: () => c, sort: () => c, lean: async () => rows, then: (res: any) => Promise.resolve(rows).then(res) }; return c; };

test('slotDecision: free when nobody holds it or the holder went idle, mine for the same person, busy for someone else who is active', () => {
  const now = Date.now();
  assert.equal(slotDecision(null, 'o:1', now), 'free');
  assert.equal(slotDecision({ holderId: 'o:1', seenAt: new Date(now) }, 'o:1', now), 'mine');
  assert.equal(slotDecision({ holderId: 'm:2', seenAt: new Date(now - 1000) }, 'o:1', now), 'busy');
  assert.equal(slotDecision({ holderId: 'm:2', seenAt: new Date(now - SESSION_IDLE_MS - 1) }, 'o:1', now), 'free');
  assert.equal(holderKey('member', 'abc'), 'm:abc');
  assert.equal(holderKey('owner', 'abc'), 'o:abc');
});

test('claimSlot: the first person gets the place, a second active person is refused, and the holder keeps it', async () => {
  forgetSlots();
  let held: string | null = null;
  const fake = async (_q: any, update: any) => {
    const who = update.$set.holderId;
    if (held && held !== who) { const e: any = new Error('E11000 duplicate key'); e.code = 11000; throw e; }
    held = who; return {};
  };
  await withStubs([[WorkspaceSession, 'findOneAndUpdate', fake]], async () => {
    assert.equal(await claimSlot('ws1', 'o:1'), true);
    assert.equal(await claimSlot('ws1', 'm:2'), false);
    assert.equal(await claimSlot('ws1', 'o:1'), true);
  });
});

async function entitlementsFor(sub: any, settings: any = {}) {
  invalidateModuleSwitch(); invalidatePricingSettings();
  let ent: any;
  await withStubs([
    [Plan, 'find', () => chain([])],
    [PricingSettings, 'findOne', async () => ({ key: 'global', globalOff: [], ...settings })],
    [BillingModule, 'find', () => chain([])],
    [Subscription, 'findOne', () => ({ sort: async () => sub })],
    [Subscription, 'find', () => chain([])],
    [ExtraPurchase, 'find', () => chain([])],
    [UsageAddOn, 'find', () => chain([])],
  ], async () => { ent = await getEntitlements('ws-x', { fresh: true }); });
  return ent;
}

test('a trial that ended with nothing bought: the trial seats stay, one person at a time', async () => {
  const ended: any = { _id: 's1', status: 'expired', planCode: 'base', modules: ['crm'], seats: 5, paidCount: 0, trialStart: d('2026-11-01'), trialEnd: d('2026-12-01') };
  const ent = await entitlementsFor(ended, { freeTrial: { seats: 5 } });
  assert.equal(ent.paid, false);
  assert.equal(ent.singleSession, true);
  assert.equal(ent.limits.seats, 5);
});

test('a bought plan that ran out: one person at a time too; a running plan or trial is not limited', async () => {
  const lapsed: any = { _id: 's2', status: 'expired', planCode: 'base', modules: ['crm'], seats: 20, paidCount: 1, currentPeriodEnd: d('2026-11-01') };
  assert.equal((await entitlementsFor(lapsed, { freeTrial: { seats: 5 } })).singleSession, true);
  const live: any = { _id: 's3', status: 'active', planCode: 'base', modules: ['crm'], seats: 20, paidCount: 1, cancelAtPeriodEnd: false, currentPeriodEnd: d('2099-01-01') };
  assert.equal((await entitlementsFor(live)).singleSession, false);
  const trial: any = { _id: 's4', status: 'trialing', planCode: 'base', modules: ['crm'], seats: 5, paidCount: 0, trialStart: d('2026-12-01'), trialEnd: d('2099-01-01') };
  assert.equal((await entitlementsFor(trial)).singleSession, false);
});

test('free trial credits: the SuperAdmin\'s own amounts apply during the trial, and only then', async () => {
  const GB = 1024 ** 3;
  const credits = { emailCredits: 300, aiCredits: 40, whatsappCredits: 25, storageBytes: 2 * GB };
  assert.deepEqual(freeTrialOf({ freeTrial: { seats: 5, credits } }).credits, credits);
  assert.equal(freeTrialOf({ freeTrial: { seats: 5 } }).credits, undefined);
  const trial: any = { _id: 's4', status: 'trialing', planCode: 'base', modules: ['crm'], seats: 5, paidCount: 0, trialStart: d('2026-12-01'), trialEnd: d('2099-01-01') };
  const ent = await entitlementsFor(trial, { freeTrial: { seats: 5, credits } });
  assert.equal(ent.limits.emailCredits, 300);
  assert.equal(ent.limits.whatsappCredits, 25);
  assert.equal(ent.limits.aiCredits, 40);
  assert.equal(ent.limits.storageBytes, 2 * GB);
});
