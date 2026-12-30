/**
 * Cubigent affiliate integration with a fake partner service at `fetch`:
 * referral-code checks, click tracking, signup attribution (+ name sync),
 * the partner-billing outbox (ordering, waiting for attribution, retries,
 * give-up) and the super-admin bridge proxy (allow-list, headers, 401 masking).
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createSuperAdmin } from '../helpers/factories';
import User from '../../src/models/User';
import PartnerBillingOutbox from '../../src/models/PartnerBillingOutbox';
import * as A from '../../src/services/affiliateService';
import * as PB from '../../src/services/partnerBillingService';
import { affiliatePermissionFor, matchBridgeRoute } from '../../src/services/affiliateAdminBridge';

const BASE = 'https://partners.test';
type Reply = { status?: number; body?: any; raw?: string; throws?: Error };
let replies: Record<string, Reply | ((init: any) => Reply)>;
let calls: Array<{ url: string; init: any }>;
let fetchSpy: jest.SpyInstance;

beforeEach(() => {
  Object.assign(process.env, { AFFILIATE_API_URL: BASE + '/', AFFILIATE_INTERNAL_SECRET: 'int-secret', AFFILIATE_ADMIN_BRIDGE_SECRET: 'bridge-secret', PARTNER_BILLING_WEBHOOK_SECRET: 'pb-secret' });
  replies = {};
  calls = [];
  fetchSpy = jest.spyOn(global, 'fetch' as any).mockImplementation((async (url: string, init: any) => {
    calls.push({ url, init });
    const key = Object.keys(replies).find((k) => String(url).includes(k));
    const r0 = key ? replies[key] : { status: 404, body: { message: 'no route' } };
    const r = typeof r0 === 'function' ? r0(init) : r0;
    if (r.throws) throw r.throws;
    return new Response(r.raw ?? (r.body === undefined ? '' : JSON.stringify(r.body)), { status: r.status ?? 200 });
  }) as any);
});
afterEach(() => {
  fetchSpy.mockRestore();
  for (const k of ['AFFILIATE_API_URL', 'AFFILIATE_INTERNAL_SECRET', 'AFFILIATE_ADMIN_BRIDGE_SECRET', 'PARTNER_BILLING_WEBHOOK_SECRET']) delete process.env[k];
});

async function referredOwner(status: string, code = 'PARTNER-42') {
  const owner = await createOwner({ company: { name: 'Acme Pvt Ltd' } });
  await User.updateOne({ _id: owner.id }, { $set: { isVerified: true, referral: { code, status, attempts: 0 } } });
  return owner;
}

describe('Affiliate referrals', () => {
  it('TC-AFF-001 @regression code normalisation and format checks need no network', async () => {
    expect(A.normalizeReferralCode(' ab c-1 ')).toBe('ABC-1');
    expect(A.normalizeReferralCode(5)).toBe('');
    expect(A.isWellFormedReferralCode('AB')).toBe(false);
    expect(await A.checkReferralCode('!!')).toMatchObject({ status: 'invalid', reason: 'invalid_format' });
    expect(A.publicReason('inactive')).toBe('invalid');
    expect(A.invalidCodeMessage('self_referral')).toMatch(/own referral code/);
    expect(calls).toHaveLength(0);
    expect(A.isAffiliateConfigured()).toBe(true);
  });

  it('TC-AFF-002 @smoke checkReferralCode: valid, invalid, unavailable (5xx, 401, timeout, bad JSON, not configured)', async () => {
    replies['/validate-code'] = { body: { valid: true, referralCode: 'PARTNER-42', displayName: 'Asha' } };
    expect(await A.checkReferralCode('partner-42', 'x@y.test')).toEqual({ status: 'valid', referralCode: 'PARTNER-42', displayName: 'Asha' });
    expect(calls[0].url).toBe(`${BASE}/api/internal/referrals/validate-code`);
    expect(calls[0].init.headers['X-Cubigent-Internal-Secret']).toBe('int-secret');
    replies['/validate-code'] = { body: { valid: false, reason: 'self_referral' } };
    expect(await A.checkReferralCode('PARTNER-42')).toMatchObject({ status: 'invalid', reason: 'self_referral' });
    for (const r of [{ status: 500, body: {} }, { status: 401, body: {} }, { raw: 'not json' }, { throws: Object.assign(new Error('t'), { name: 'TimeoutError' }) }, { throws: new Error('ECONNREFUSED') }]) {
      replies['/validate-code'] = r;
      expect((await A.checkReferralCode('PARTNER-42')).status).toBe('unavailable');
    }
    delete process.env.AFFILIATE_INTERNAL_SECRET;
    expect((await A.checkReferralCode('PARTNER-42')).status).toBe('unavailable');
  });

  it('TC-AFF-003 @regression referral link clicks are tracked best-effort', async () => {
    replies['/click'] = { body: { tracked: true, visitorId: 'v1' } };
    expect(await A.trackReferralClick({ code: 'partner-42' } as any)).toEqual({ tracked: true, visitorId: 'v1' });
    replies['/click'] = { body: { tracked: false } };
    expect(await A.trackReferralClick({ code: 'PARTNER-42' } as any)).toEqual({ tracked: false });
    expect(await A.trackReferralClick({ code: '?' } as any)).toEqual({ tracked: false });
  });

  it('TC-AFF-004 @smoke signup attribution records attributed / not_attributed / failed (409 race retries)', async () => {
    const owner = await referredOwner('pending');
    replies['/signup-attribution'] = { body: { attributed: true, partnerCode: 'P42' } };
    expect(await A.attributeReferralForUser(owner.id)).toEqual({ status: 'attributed', partnerCode: 'P42' });
    let u: any = await User.findById(owner.id).lean();
    expect(u.referral).toMatchObject({ status: 'attributed', partnerCode: 'P42', attempts: 1 });
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ crmUserId: owner.id, organizationName: 'Acme Pvt Ltd', organizationNameIsPlaceholder: false });
    expect(await A.attributeReferralForUser(owner.id)).toBeNull(); // already final

    const o2 = await referredOwner('pending');
    replies['/signup-attribution'] = { status: 409, body: { message: 'race' } };
    expect(await A.attributeReferralForUser(o2.id)).toMatchObject({ status: 'failed', reason: /concurrent/ });
    replies['/signup-attribution'] = { body: { attributed: false, reason: 'self_referral' } };
    expect(await A.attributeReferralForUser(o2.id)).toEqual({ status: 'not_attributed', reason: 'self_referral' });
    u = await User.findById(o2.id).lean();
    expect(u.referral).toMatchObject({ status: 'not_attributed', reason: 'self_referral', attempts: 2 });
    expect(await A.attributeReferralForUser('65f0a0a0a0a0a0a0a0a0a0a0')).toBeNull();
  });

  it('TC-AFF-005 @regression after the company step: attributed → name sync; pending/failed → attribution', async () => {
    const done = await referredOwner('attributed');
    replies['/signup-attribution'] = { status: 500, body: {} };
    await A.refreshReferralAfterCompanyStep(done.id);
    expect(calls).toHaveLength(1);
    const pending = await referredOwner('failed');
    replies['/signup-attribution'] = { body: { attributed: true } };
    await A.refreshReferralAfterCompanyStep(pending.id);
    expect((await User.findById(pending.id).lean() as any).referral.status).toBe('attributed');
    const plain = await createOwner();
    await A.refreshReferralAfterCompanyStep(plain.id);
    expect(calls).toHaveLength(2);
    expect(A.buildSignupPayload({ _id: 'x', name: 'Zed', email: 'z@z.test', company: undefined, referral: { code: 'C' } } as any)).toMatchObject({ organizationName: "Zed's workspace", organizationNameIsPlaceholder: true });
  });
});

describe('Partner billing outbox', () => {
  const event = (workspaceId: string, n: number) => ({ eventId: `evt-${workspaceId}-${n}`, workspaceId, type: 'payment.succeeded', data: { amountMinor: n * 100 } });

  it('TC-PBILL-001 @smoke events for an attributed workspace are delivered in order and signed', async () => {
    const owner = await referredOwner('attributed');
    replies['/api/webhooks/billing'] = { body: { ok: true } };
    await PB.enqueuePartnerEvent(event(owner.id, 1));
    await PB.enqueuePartnerEvent(event(owner.id, 1)); // duplicate → idempotent
    await PB.enqueuePartnerEvent(event(owner.id, 2));
    expect(await PartnerBillingOutbox.countDocuments()).toBe(2);
    expect(await PB.dispatchDuePartnerEvents()).toBe(1);
    const rows = await PartnerBillingOutbox.find().sort({ createdAt: 1 }).lean();
    expect(rows.map((r: any) => r.status)).toEqual(['sent', 'sent']);
    expect(calls.map((c) => JSON.parse(c.init.body).id)).toEqual([`evt-${owner.id}-1`, `evt-${owner.id}-2`]);
    expect(calls[0].init.headers['X-Cubigent-Signature']).toBe(PB.signPartnerPayload(calls[0].init.body, 'pb-secret'));
  });

  it('TC-PBILL-002 @regression no referral → skipped; pending referral → held; failures retry then block later events', async () => {
    const plain = await createOwner();
    await PB.enqueuePartnerEvent(event(plain.id, 1));
    await PB.dispatchWorkspace(plain.id);
    expect((await PartnerBillingOutbox.findOne({ workspaceId: plain.id }).lean() as any).status).toBe('skipped');

    const waiting = await referredOwner('pending');
    await PB.enqueuePartnerEvent(event(waiting.id, 1));
    await PB.dispatchWorkspace(waiting.id);
    const held: any = await PartnerBillingOutbox.findOne({ workspaceId: waiting.id }).lean();
    expect(held).toMatchObject({ status: 'pending', lastError: 'referral is pending' });

    const declined = await referredOwner('not_attributed');
    await PB.enqueuePartnerEvent(event(declined.id, 1));
    await PB.dispatchWorkspace(declined.id);
    expect((await PartnerBillingOutbox.findOne({ workspaceId: declined.id }).lean() as any).status).toBe('skipped');

    const live = await referredOwner('attributed');
    replies['/api/webhooks/billing'] = { status: 401, body: { message: 'bad signature' } };
    await PB.enqueuePartnerEvent(event(live.id, 1));
    await PB.enqueuePartnerEvent(event(live.id, 2));
    await PB.dispatchWorkspace(live.id);
    const rows: any[] = await PartnerBillingOutbox.find({ workspaceId: live.id }).sort({ createdAt: 1 }).lean();
    expect(rows.map((r) => [r.status, r.attempts])).toEqual([['pending', 1], ['pending', 0]]);
    await PartnerBillingOutbox.updateOne({ _id: rows[0]._id }, { $set: { attempts: PB.MAX_FORWARD_ATTEMPTS - 1 } });
    replies['/api/webhooks/billing'] = { throws: Object.assign(new Error('t'), { name: 'TimeoutError' }) };
    await PB.dispatchWorkspace(live.id);
    const after: any[] = await PartnerBillingOutbox.find({ workspaceId: live.id }).sort({ createdAt: 1 }).lean();
    expect(after[0]).toMatchObject({ status: 'failed', lastError: 'partner service timed out' });
    expect(PB.nextDelayMs(1)).toBeLessThan(PB.nextDelayMs(5));
  });

  it('TC-PBILL-003 @regression nothing is sent when partner billing is not configured', async () => {
    delete process.env.PARTNER_BILLING_WEBHOOK_SECRET;
    expect(PB.isPartnerBillingConfigured()).toBe(false);
    expect(await PB.dispatchDuePartnerEvents()).toBe(0);
    await PB.dispatchWorkspace('65f0a0a0a0a0a0a0a0a0a0a0');
    expect(calls).toHaveLength(0);
  });
});

describe('Super-admin affiliate bridge (/api/superadmin/affiliate)', () => {
  it('TC-AFFB-001 @smoke allow-listed GETs are proxied with the bridge secret and admin email', async () => {
    const sa = await createSuperAdmin();
    replies['/api/internal/admin/overview'] = { body: { partners: 3 } };
    const r = await as(sa.token).get('/api/superadmin/affiliate/overview');
    expectStatus(r, 200);
    expect(r.body).toEqual({ partners: 3 });
    expect(calls[0].init.headers).toMatchObject({ 'X-Cubigent-Admin-Bridge-Secret': 'bridge-secret', 'X-Cubigent-Admin-Email': expect.stringContaining('@') });
    replies['/api/internal/admin/referrals'] = { body: [] };
    await as(sa.token).get('/api/superadmin/affiliate/referrals').query({ partner: 'P42', evil: '1' });
    expect(calls[1].url).toBe(`${BASE}/api/internal/admin/referrals?partner=P42`);
  });

  it('TC-AFFB-002 @regression PATCH bodies are filtered to allowed keys; unknown routes 404', async () => {
    const sa = await createSuperAdmin();
    const id = '65f0a0a0a0a0a0a0a0a0a0a0';
    replies[`/partners/${id}`] = (init) => ({ body: JSON.parse(init.body) });
    const r = await as(sa.token).patch(`/api/superadmin/affiliate/partners/${id}`).send({ status: 'suspended', payoutIban: 'steal' });
    expectStatus(r, 200);
    expect(r.body).toEqual({ status: 'suspended' });
    expect((await as(sa.token).get('/api/superadmin/affiliate/secrets')).status).toBe(404);
    expect((await as(sa.token).delete('/api/superadmin/affiliate/partners')).status).toBe(404);
  });

  it('TC-AFFB-003 @regression upstream 401/503 become 502; network failures are 502; unconfigured is 503', async () => {
    const sa = await createSuperAdmin();
    replies['/overview'] = { status: 401, body: { message: 'secret mismatch' } };
    expect((await as(sa.token).get('/api/superadmin/affiliate/overview')).status).toBe(502);
    replies['/overview'] = { raw: 'plain text', status: 400 };
    const plain = await as(sa.token).get('/api/superadmin/affiliate/overview');
    expect(plain.status).toBe(400);
    expect(plain.body).toEqual({ message: 'plain text' });
    replies['/overview'] = { throws: new Error('ECONNREFUSED') };
    expect((await as(sa.token).get('/api/superadmin/affiliate/overview')).body.message).toBe('Affiliate service is unreachable');
    replies['/overview'] = { throws: Object.assign(new Error('t'), { name: 'TimeoutError' }) };
    expect((await as(sa.token).get('/api/superadmin/affiliate/overview')).body.message).toBe('Affiliate service timed out');
    delete process.env.AFFILIATE_ADMIN_BRIDGE_SECRET;
    expect((await as(sa.token).get('/api/superadmin/affiliate/overview')).status).toBe(503);
  });

  it('TC-AFFB-004 @regression workspace owners and anonymous callers cannot reach the bridge; permission map', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/superadmin/affiliate/overview')).status).toBe(403);
    expect((await api().get('/api/superadmin/affiliate/fraud')).status).toBe(401);
    expect(affiliatePermissionFor('GET', '/payouts/payable')).toEqual({ module: 'affiliatePayouts', action: 'read' });
    expect(affiliatePermissionFor('GET', '/fraud')).toBeNull();
    expect(matchBridgeRoute('POST', '/payouts/run')).toBeTruthy();
    expect(matchBridgeRoute('GET', '/payouts/run')).toBeUndefined();
  });
});
