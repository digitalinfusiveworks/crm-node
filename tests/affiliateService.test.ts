// Run: npm test   (node:test + ts-node, no database needed — fetch and the
// User model are stubbed)
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import User from '../src/models/User';
import {
  normalizeReferralCode,
  isWellFormedReferralCode,
  checkReferralCode,
  buildSignupPayload,
  interpretAttributionResponse,
  attributeReferralForUser,
  refreshReferralAfterCompanyStep,
  publicReason,
  trackReferralClick,
} from '../src/services/affiliateService';

type FetchCall = { url: string; body: any; headers: any };
let calls: FetchCall[] = [];
let respond: (url: string, body: any) => { status: number; body: any } | Error;

beforeEach(() => {
  process.env.AFFILIATE_API_URL = 'http://partners.test/';
  process.env.AFFILIATE_INTERNAL_SECRET = 's3cret';
  calls = [];
  respond = () => ({ status: 200, body: {} });
  (globalThis as any).fetch = async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    const r = respond(url, body);
    if (r instanceof Error) throw r;
    return { status: r.status, text: async () => JSON.stringify(r.body) };
  };
});

// Minimal in-memory User stand-in.
function stubUser(doc: any) {
  const state = { doc: { _id: 'u1', name: 'Priya', email: 'priya@acme.com', isVerified: true, company: {}, ...doc }, updates: [] as any[] };
  (User as any).findById = () => {
    const q: any = Promise.resolve(state.doc);
    q.select = () => q;
    return q;
  };
  (User as any).updateOne = async (_f: any, u: any) => {
    state.updates.push(u);
    for (const [k, v] of Object.entries(u.$set || {})) state.doc.referral[k.split('.')[1]] = v;
    return {};
  };
  return state;
}

test('normalize and shape check', () => {
  assert.equal(normalizeReferralCode(' rahul - 7k4p '), 'RAHUL-7K4P');
  assert.equal(normalizeReferralCode(42), '');
  assert.equal(isWellFormedReferralCode('RAHUL-7K4P'), true);
  assert.equal(isWellFormedReferralCode('RA'), false);
  assert.equal(isWellFormedReferralCode("R'; DROP"), false);
});

test('publicReason hides not_found vs inactive', () => {
  assert.equal(publicReason('not_found'), 'invalid');
  assert.equal(publicReason('inactive'), 'invalid');
  assert.equal(publicReason('self_referral'), 'self_referral');
});

test('checkReferralCode: valid code calls partner service with secret header', async () => {
  respond = () => ({ status: 200, body: { valid: true, referralCode: 'RAHUL-7K4P', displayName: 'Rahul' } });
  const r = await checkReferralCode('rahul-7k4p', 'priya@acme.com');
  assert.deepEqual(r, { status: 'valid', referralCode: 'RAHUL-7K4P', displayName: 'Rahul' });
  assert.equal(calls[0].url, 'http://partners.test/api/internal/referrals/validate-code');
  assert.equal(calls[0].headers['X-Cubigent-Internal-Secret'], 's3cret');
  assert.deepEqual(calls[0].body, { code: 'RAHUL-7K4P', email: 'priya@acme.com' });
});

test('checkReferralCode: junk is rejected without a network call', async () => {
  const r = await checkReferralCode('!!');
  assert.equal(r.status, 'invalid');
  assert.equal(calls.length, 0);
});

test('checkReferralCode: invalid and self-referral get the right messages', async () => {
  respond = () => ({ status: 200, body: { valid: false, reason: 'inactive' } });
  const a = await checkReferralCode('MEERA-Q63B');
  assert.equal(a.status, 'invalid');
  assert.match((a as any).message, /not valid/);
  respond = () => ({ status: 200, body: { valid: false, reason: 'self_referral' } });
  const b = await checkReferralCode('MEERA-Q63B');
  assert.match((b as any).message, /own referral code/);
});

test('checkReferralCode: network error, timeout, 5xx, wrong secret and missing config are all "unavailable"', async () => {
  respond = () => new Error('ECONNREFUSED');
  assert.equal((await checkReferralCode('RAHUL-7K4P')).status, 'unavailable');
  respond = () => Object.assign(new Error('t'), { name: 'TimeoutError' });
  assert.equal((await checkReferralCode('RAHUL-7K4P')).status, 'unavailable');
  respond = () => ({ status: 502, body: {} });
  assert.equal((await checkReferralCode('RAHUL-7K4P')).status, 'unavailable');
  const err = console.error; console.error = () => {};
  respond = () => ({ status: 401, body: { message: 'Invalid internal service credentials' } });
  assert.equal((await checkReferralCode('RAHUL-7K4P')).status, 'unavailable');
  console.error = err;
  delete process.env.AFFILIATE_API_URL;
  assert.equal((await checkReferralCode('RAHUL-7K4P')).status, 'unavailable');
});

test('buildSignupPayload uses the workspace id and a placeholder name until the company step', () => {
  const p = buildSignupPayload({ _id: 'u1', name: 'Priya', email: 'priya@acme.com', company: {}, referral: { code: 'RAHUL-7K4P' } } as any);
  assert.deepEqual(p, {
    referralCode: 'RAHUL-7K4P', crmUserId: 'u1', crmOrganizationId: 'u1', orgCode: 'u1',
    organizationName: "Priya's workspace", organizationNameIsPlaceholder: true, existingCustomer: false, signupEmail: 'priya@acme.com',
  });
  const q = buildSignupPayload({ _id: 'u1', name: 'Priya', email: 'x', company: { name: ' Acme ' }, referral: {} } as any);
  assert.equal(q.organizationName, 'Acme');
  assert.equal(q.organizationNameIsPlaceholder, false);
});

test('interpretAttributionResponse maps partner-service answers', () => {
  assert.deepEqual(interpretAttributionResponse({ ok: true, status: 200, body: { attributed: true, partnerCode: 'PTR-1' } }), { status: 'attributed', partnerCode: 'PTR-1' });
  assert.deepEqual(interpretAttributionResponse({ ok: true, status: 202, body: { attributed: false, reason: 'self-referral is not eligible' } }), { status: 'not_attributed', reason: 'self-referral is not eligible' });
  assert.deepEqual(interpretAttributionResponse({ ok: false, error: 'partner service timed out' }), { status: 'failed', reason: 'partner service timed out' });
  // concurrent duplicate on the partner side -> retry, not a final "no"
  assert.equal(interpretAttributionResponse({ ok: true, status: 409, body: { message: 'Duplicate value' } }).status, 'failed');
});

test('attributeReferralForUser records success on the user', async () => {
  const s = stubUser({ referral: { code: 'RAHUL-7K4P', status: 'pending', attempts: 0 } });
  respond = () => ({ status: 200, body: { attributed: true, partnerCode: 'PTR-0001' } });
  const r = await attributeReferralForUser('u1');
  assert.equal(r?.status, 'attributed');
  assert.equal(calls[0].url, 'http://partners.test/api/internal/referrals/signup-attribution');
  const u = s.updates[0];
  assert.equal(u.$set['referral.status'], 'attributed');
  assert.equal(u.$set['referral.partnerCode'], 'PTR-0001');
  assert.deepEqual(u.$unset, { 'referral.reason': 1 });
  assert.deepEqual(u.$inc, { 'referral.attempts': 1 });
});

test('attributeReferralForUser marks failed (retryable) when the service is down, and never throws', async () => {
  const s = stubUser({ referral: { code: 'RAHUL-7K4P', status: 'pending', attempts: 0 } });
  respond = () => new Error('ECONNREFUSED');
  const warn = console.warn; console.warn = () => {};
  const r = await attributeReferralForUser('u1');
  console.warn = warn;
  assert.equal(r?.status, 'failed');
  assert.equal(s.updates[0].$set['referral.status'], 'failed');
  assert.equal(s.updates[0].$set['referral.reason'], 'ECONNREFUSED');
});

test('attributeReferralForUser skips unverified users and final states', async () => {
  stubUser({ isVerified: false, referral: { code: 'RAHUL-7K4P', status: 'pending' } });
  assert.equal(await attributeReferralForUser('u1'), null);
  stubUser({ referral: { code: 'RAHUL-7K4P', status: 'not_attributed' } });
  assert.equal(await attributeReferralForUser('u1'), null);
  stubUser({ referral: { code: 'RAHUL-7K4P', status: 'attributed' } });
  assert.equal(await attributeReferralForUser('u1'), null);
  assert.equal(calls.length, 0);
});

test('company step re-sends with the real name when already attributed', async () => {
  stubUser({ company: { name: 'Acme Pvt Ltd' }, referral: { code: 'RAHUL-7K4P', status: 'attributed' } });
  respond = () => ({ status: 200, body: { attributed: true, duplicate: true } });
  await refreshReferralAfterCompanyStep('u1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.organizationName, 'Acme Pvt Ltd');
});

test('company step completes a still-pending attribution with the real name', async () => {
  const s = stubUser({ company: { name: 'Acme Pvt Ltd' }, referral: { code: 'RAHUL-7K4P', status: 'pending', attempts: 1 } });
  respond = () => ({ status: 200, body: { attributed: true, partnerCode: 'PTR-0001' } });
  await refreshReferralAfterCompanyStep('u1');
  assert.equal(calls[0].body.organizationName, 'Acme Pvt Ltd');
  assert.equal(s.doc.referral.status, 'attributed');
});

test('referral link visit is forwarded to the partner service with the internal secret', async () => {
  respond = () => ({ status: 200, body: { tracked: true, visitorId: 'visitor_abc12345' } });
  const r = await trackReferralClick({ code: ' romi-p9fd ', landingPage: '/register', utm: { source: 'linkedin' } });
  assert.deepEqual(r, { tracked: true, visitorId: 'visitor_abc12345' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://partners.test/api/internal/referrals/click');
  assert.equal(calls[0].headers['X-Cubigent-Internal-Secret'], 's3cret');
  assert.equal(calls[0].body.code, 'ROMI-P9FD');
  assert.equal(calls[0].body.utm.source, 'linkedin');
});

test('referral link visit: junk code is never sent, and a down partner service is harmless', async () => {
  assert.deepEqual(await trackReferralClick({ code: '<script>' }), { tracked: false });
  assert.equal(calls.length, 0);
  respond = () => new Error('connect ECONNREFUSED');
  assert.deepEqual(await trackReferralClick({ code: 'ROMI-P9FD' }), { tracked: false });
});