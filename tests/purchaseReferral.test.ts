// Run: npm test   (node:test + ts-node; no database: fetch and the models are stubbed)
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import User from '../src/models/User';
import Subscription from '../src/models/Subscription';
import BillingPayment from '../src/models/BillingPayment';
import BillingAuditLog from '../src/models/BillingAuditLog';
import { getReferralState, attachReferralAtPurchase, interpretRejection } from '../src/services/purchaseReferralService';
import { BillingError } from '../src/services/payments/billingSupport';

const prepaidService = require('../src/services/payments/prepaidService');
const { createOrder } = require('../src/controllers/billing');

type FetchCall = { url: string; body: any };
let calls: FetchCall[] = [];
let respond: (body: any) => { status: number; body: any } | Error;
let updates: Array<{ filter: any; update: any }> = [];
let audits: any[] = [];
let paid = false;

const owner = (over: any = {}) => ({ _id: 'ws1', name: 'Priya', email: 'priya@acme.com', isVerified: true, company: { name: 'Acme' }, ...over });

function stubWorld(doc: any) {
  (User as any).findById = () => { const q: any = Promise.resolve(doc); q.select = () => q; return q; };
  (User as any).updateOne = async (filter: any, update: any) => { updates.push({ filter, update }); return {}; };
  (BillingPayment as any).exists = async () => (paid ? { _id: 'p1' } : null);
  (Subscription as any).exists = async () => null;
  (BillingAuditLog as any).create = async (e: any) => { audits.push(e); return e; };
}

beforeEach(() => {
  process.env.AFFILIATE_API_URL = 'http://partners.test';
  process.env.AFFILIATE_INTERNAL_SECRET = 's3cret';
  calls = []; updates = []; audits = []; paid = false;
  respond = () => ({ status: 200, body: { attributed: true, partnerCode: 'PTR-0001' } });
  (globalThis as any).fetch = async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const r = respond(JSON.parse(init.body));
    if (r instanceof Error) throw r;
    return { status: r.status, text: async () => JSON.stringify(r.body) };
  };
  stubWorld(owner());
});

// ─── who may add a code ──────────────────────────────────────────────────────
test('a workspace that signed up on its own can add a code', async () => {
  assert.deepEqual(await getReferralState('ws1'), { canEnterCode: true });
});

test('a workspace already referred at signup cannot add another', async () => {
  stubWorld(owner({ referral: { code: 'RAHUL-7K4P', status: 'attributed' } }));
  assert.deepEqual(await getReferralState('ws1'), { canEnterCode: false, reason: 'ALREADY_REFERRED', code: 'RAHUL-7K4P', pending: false });
});

test('a signup code that is still being applied counts as already referred', async () => {
  for (const status of ['pending', 'failed']) {
    stubWorld(owner({ referral: { code: 'RAHUL-7K4P', status } }));
    const s: any = await getReferralState('ws1');
    assert.equal(s.reason, 'ALREADY_REFERRED');
    assert.equal(s.pending, true);
  }
});

test('a signup code that was rejected leaves room to try another', async () => {
  stubWorld(owner({ referral: { code: 'BAD-CODE', status: 'not_attributed', reason: 'rejected' } }));
  assert.deepEqual(await getReferralState('ws1'), { canEnterCode: true });
});

test('a workspace that has already paid is an existing customer', async () => {
  paid = true;
  assert.deepEqual(await getReferralState('ws1'), { canEnterCode: false, reason: 'ALREADY_CUSTOMER' });
});

test('with the affiliate integration switched off there is no code box', async () => {
  delete process.env.AFFILIATE_API_URL;
  assert.deepEqual(await getReferralState('ws1'), { canEnterCode: false, reason: 'NOT_AVAILABLE' });
});

// ─── attaching a code ────────────────────────────────────────────────────────
test('a valid code is attributed through the partner service and saved on the workspace', async () => {
  const r = await attachReferralAtPurchase('ws1', '  rahul-7k4p ', 'owner:1');
  assert.deepEqual(r, { status: 'attributed', code: 'RAHUL-7K4P', partnerCode: 'PTR-0001' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://partners.test/api/internal/referrals/signup-attribution');
  assert.equal(calls[0].body.referralCode, 'RAHUL-7K4P');
  assert.equal(calls[0].body.entryPoint, 'checkout');
  assert.equal(calls[0].body.signupEmail, 'priya@acme.com', 'lets the partner service refuse a self-referral');
  assert.equal(calls[0].body.crmOrganizationId, 'ws1');
  assert.equal(calls[0].body.orgCode, 'ws1');
  assert.equal(calls[0].body.existingCustomer, false);

  assert.equal(updates.length, 1);
  const saved = updates[0].update.$set.referral;
  assert.equal(saved.code, 'RAHUL-7K4P');
  assert.equal(saved.status, 'attributed');
  assert.equal(saved.partnerCode, 'PTR-0001');
  assert.equal(saved.entryPoint, 'checkout');
  assert.ok(saved.attributedAt instanceof Date);
  // never overwrites a referral that was attributed a moment earlier
  assert.deepEqual(updates[0].filter.$or, [{ 'referral.code': { $exists: false } }, { 'referral.status': 'not_attributed' }]);
  assert.equal(audits[0].action, 'referral.attached_at_checkout');
});

test('nothing typed means nothing happens', async () => {
  for (const v of [undefined, '', '   ', null]) assert.deepEqual(await attachReferralAtPurchase('ws1', v, 'o'), { status: 'none' });
  assert.equal(calls.length, 0);
});

test('a malformed code is refused without calling the partner service', async () => {
  for (const v of ['A', 'has space inside!', 'x'.repeat(40)]) {
    await assert.rejects(attachReferralAtPurchase('ws1', v, 'o'), (e: any) => e instanceof BillingError && e.code === 'REFERRAL_CODE_INVALID' && e.status === 422);
  }
  // Not text at all (e.g. a crafted object) counts as nothing typed: no partner call, nothing saved.
  assert.deepEqual(await attachReferralAtPurchase('ws1', { $ne: 1 }, 'o'), { status: 'none' });
  assert.equal(calls.length, 0);
});

test('an unknown or suspended code stops the purchase and saves nothing', async () => {
  respond = () => ({ status: 202, body: { attributed: false, reason: 'referral code rejected: not_found' } });
  await assert.rejects(attachReferralAtPurchase('ws1', 'NOPE-1234', 'o'), (e: any) => e.code === 'REFERRAL_CODE_INVALID' && /not valid/.test(e.message));
  assert.equal(updates.length, 0, 'a failed attempt leaves no trace for the retry job to pick up later');
});

test('your own code is refused with its own message', async () => {
  respond = () => ({ status: 202, body: { attributed: false, reason: 'self-referral is not eligible' } });
  await assert.rejects(attachReferralAtPurchase('ws1', 'PRIYA-AAAA', 'o'), (e: any) => e.code === 'REFERRAL_CODE_INVALID' && /own referral code/.test(e.message));
  assert.equal(updates.length, 0);
});

test('if the partner service cannot be reached the purchase stops, so no commission is silently lost', async () => {
  for (const down of [new Error('ECONNREFUSED'), { status: 503, body: {} }, { status: 500, body: { message: 'x' } }] as any[]) {
    respond = () => down;
    await assert.rejects(attachReferralAtPurchase('ws1', 'RAHUL-7K4P', 'o'), (e: any) => e.code === 'REFERRAL_UNAVAILABLE' && e.status === 503 && /remove the code/.test(e.message));
  }
  assert.equal(updates.length, 0, 'nothing is saved, so a background retry can never attribute it after they paid without it');
});

test('a leftover code on a workspace that already has a referral is ignored, never blocking the payment', async () => {
  stubWorld(owner({ referral: { code: 'RAHUL-7K4P', status: 'attributed' } }));
  assert.deepEqual(await attachReferralAtPurchase('ws1', 'MEERA-Q63B', 'o'), { status: 'ignored', reason: 'ALREADY_REFERRED' });
  assert.equal(calls.length, 0);
  assert.equal(updates.length, 0);
});

test('a leftover code on an existing customer is ignored', async () => {
  paid = true;
  assert.deepEqual(await attachReferralAtPurchase('ws1', 'RAHUL-7K4P', 'o'), { status: 'ignored', reason: 'ALREADY_CUSTOMER' });
  assert.equal(calls.length, 0);
});

test('the partner service saying "existing customer" or "already locked" is ignored, not an error', async () => {
  for (const reason of ['existing customer is not eligible', 'partner of record already locked']) {
    respond = () => ({ status: 202, body: { attributed: false, reason } });
    assert.equal((await attachReferralAtPurchase('ws1', 'RAHUL-7K4P', 'o')).status, 'ignored');
  }
  assert.equal(updates.length, 0);
});

test('trying the same code again after closing the payment window is a quiet success', async () => {
  stubWorld(owner({ referral: { code: 'RAHUL-7K4P', status: 'attributed', partnerCode: 'PTR-0001' } }));
  assert.deepEqual(await attachReferralAtPurchase('ws1', 'rahul-7k4p', 'o'), { status: 'attributed', code: 'RAHUL-7K4P', partnerCode: 'PTR-0001', alreadyApplied: true });
  assert.equal(calls.length, 0);
});

test('a workspace that has not verified its email is ignored', async () => {
  stubWorld(owner({ isVerified: false }));
  assert.equal((await attachReferralAtPurchase('ws1', 'RAHUL-7K4P', 'o')).status, 'ignored');
  assert.equal(calls.length, 0);
});

test('interpretRejection maps the partner service reasons', () => {
  assert.equal(interpretRejection('self-referral is not eligible').kind, 'invalid');
  assert.equal(interpretRejection('referral code rejected: inactive').kind, 'invalid');
  assert.equal(interpretRejection('no active eligible attribution').kind, 'invalid');
  assert.equal(interpretRejection('existing customer is not eligible').kind, 'ignore');
  assert.equal(interpretRejection('partner of record already locked').kind, 'ignore');
  assert.equal(interpretRejection('something new').kind, 'invalid');
  assert.equal(interpretRejection(undefined as any).kind, 'invalid');
});

// ─── the purchase endpoint itself ────────────────────────────────────────────
const fakeRes = () => { const r: any = { statusCode: 200, body: undefined }; r.status = (c: number) => { r.statusCode = c; return r; }; r.json = (b: any) => { r.body = b; return r; }; return r; };
const orderReq = (referralCode?: string) => ({
  workspaceId: 'ws1', userId: 'ws1', accountType: 'owner',
  body: { modules: ['crm'], gateway: 'razorpay', termMonths: 12, seats: 1, ...(referralCode ? { referralCode } : {}) },
} as any);

test('POST /orders with a wrong code answers 422 and never starts the payment', async () => {
  respond = () => ({ status: 202, body: { attributed: false, reason: 'referral code rejected: not_found' } });
  let started = false;
  const orig = prepaidService.startPrepaidOrder;
  prepaidService.startPrepaidOrder = async () => { started = true; return { intentId: 'i1' }; };
  try {
    const res = fakeRes();
    await createOrder(orderReq('NOPE-1234'), res);
    assert.equal(res.statusCode, 422);
    assert.equal(res.body.code, 'REFERRAL_CODE_INVALID');
    assert.equal(started, false);
  } finally { prepaidService.startPrepaidOrder = orig; }
});

test('POST /orders with a good code attributes first, then starts the payment', async () => {
  const order: string[] = [];
  respond = (body) => { order.push('attribution'); return { status: 200, body: { attributed: true, partnerCode: 'PTR-0001' } }; };
  const orig = prepaidService.startPrepaidOrder;
  prepaidService.startPrepaidOrder = async () => { order.push('payment'); return { intentId: 'i1' }; };
  try {
    const res = fakeRes();
    await createOrder(orderReq('rahul-7k4p'), res);
    assert.equal(res.statusCode, 201);
    assert.deepEqual(order, ['attribution', 'payment'], 'the partner service is told BEFORE the money moves');
  } finally { prepaidService.startPrepaidOrder = orig; }
});

test('POST /orders without a code behaves exactly as before and makes no partner call', async () => {
  const orig = prepaidService.startPrepaidOrder;
  prepaidService.startPrepaidOrder = async () => ({ intentId: 'i1' });
  try {
    const res = fakeRes();
    await createOrder(orderReq(), res);
    assert.equal(res.statusCode, 201);
    assert.equal(calls.length, 0);
  } finally { prepaidService.startPrepaidOrder = orig; }
});

test('POST /orders with a stale code on an existing customer still goes through', async () => {
  paid = true;
  const orig = prepaidService.startPrepaidOrder;
  prepaidService.startPrepaidOrder = async () => ({ intentId: 'i1' });
  try {
    const res = fakeRes();
    await createOrder(orderReq('RAHUL-7K4P'), res);
    assert.equal(res.statusCode, 201, 'a leftover code must never block a renewal');
    assert.equal(calls.length, 0);
  } finally { prepaidService.startPrepaidOrder = orig; }
});
