/**
 * Performance management, billing (workspace + superadmin) and the public
 * pricing calculator.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createMember, createSuperAdmin, FULL } from '../helpers/factories';

describe('Performance (/api/performance)', () => {
  it('TC-PERF-001 @smoke owner sees performance meta with full permissions', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).get('/api/performance/meta');
    expectStatus(res, 200);
    expect(res.body.permissions.performanceSettings).toEqual({ read: true, write: true, update: true });
    expect(res.body.reviewers.map((r: any) => r.type)).toContain('User');
  });

  it('TC-PERF-002 @regression owner lists cycles, templates and an empty report', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/performance/cycles')).body).toEqual({ items: [] });
    expect((await as(owner.token).get('/api/performance/templates')).body).toEqual({ items: [] });
    const rep = await as(owner.token).get('/api/performance/reports');
    expectStatus(rep, 200);
    expect(rep.body).toMatchObject({ enrolled: 0, completed: 0 });
    expect(rep.body.distribution).toHaveLength(5);
  });

  it.each([
    ['get', '/api/performance/meta'],
    ['get', '/api/performance/cycles'],
    ['get', '/api/performance/templates'],
    ['get', '/api/performance/reports'],
    ['get', '/api/performance/audit'],
  ])('TC-PERF-003 @regression a member without performance access gets 403 on %s %s', async (method, url) => {
    const owner = await createOwner();
    const m = await createMember(owner, {});
    expect((await (as(m.token) as any)[method](url)).status).toBe(403);
  });

  it('TC-PERF-004 @regression invalid cycle / template payloads are rejected with 400 (no 500)', async () => {
    const owner = await createOwner();
    const c = await as(owner.token).post('/api/performance/cycles').send({});
    expect(c.status).toBe(400);
    expect(c.body.code).toBe('PERFORMANCE_ERROR');
    const t = await as(owner.token).post('/api/performance/templates').send({ kind: 'FORM' });
    expect(t.status).toBe(400);
  });

  it('TC-PERF-005 @regression a member with only base performance access cannot open settings templates', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { performance: FULL } });
    expectStatus(await as(m.token).get('/api/performance/cycles'), 200);
    const res = await as(m.token).get('/api/performance/templates');
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Permission denied.');
  });

  it('TC-PERF-006 @regression a member granted "performanceSettings" can use it (module-key casing)', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { performance: FULL, performanceSettings: FULL, performancesettings: FULL } });
    const meta = await as(m.token).get('/api/performance/meta');
    expect(meta.body.permissions.performanceSettings.read).toBe(true);
    expectStatus(await as(m.token).get('/api/performance/templates'), 200);
  });
});

describe('Billing (/api/billing)', () => {
  it('TC-BILL-001 @smoke a new workspace is on the free plan', async () => {
    const owner = await createOwner();
    const ent = await as(owner.token).get('/api/billing/entitlement');
    expectStatus(ent, 200);
    expect(ent.body).toMatchObject({ tier: 'free', paid: false });
    const me = await as(owner.token).get('/api/billing/me');
    expect(me.body.plan).toBe('free');
    const cur = await as(owner.token).get('/api/billing/current');
    expect(cur.body.subscription).toBeNull();
  });

  it('TC-BILL-002 @regression any workspace user can read plans, entitlement and /me', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, {});
    for (const p of ['/plans', '/entitlement', '/me']) expectStatus(await as(m.token).get('/api/billing' + p), 200);
    const plans = await as(m.token).get('/api/billing/plans');
    expect(plans.body.currencies).toEqual(expect.arrayContaining(['INR', 'USD']));
  });

  it.each([
    ['get', '/current'], ['get', '/payments'], ['get', '/invoices'], ['get', '/details'],
    ['put', '/details'], ['get', '/refund-requests'], ['post', '/quote'], ['post', '/cancel-subscription'],
  ])('TC-BILL-003 @regression a non-admin member gets 403 on %s /api/billing%s', async (method, path) => {
    const owner = await createOwner();
    const m = await createMember(owner, {});
    const res = await (as(m.token) as any)[method]('/api/billing' + path).send({});
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/owner or admin/i);
  });

  it('TC-BILL-004 @regression an Admin-level member can manage billing', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expectStatus(await as(admin.token).get('/api/billing/current'), 200);
  });

  it('TC-BILL-005 @regression owner sees empty payments/invoices and billing details with missing fields', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/billing/payments')).body).toMatchObject({ items: [], total: 0 });
    expect((await as(owner.token).get('/api/billing/invoices')).body).toMatchObject({ items: [], total: 0 });
    const d = await as(owner.token).get('/api/billing/details');
    expect(d.body.missing).toEqual(expect.arrayContaining(['country', 'address']));
  });

  it('TC-BILL-006 @regression a quote without seats/modules is a 400 INVALID_INPUT', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/billing/quote').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_INPUT');
  });
});

describe('SuperAdmin billing (/api/superadmin/billing)', () => {
  it('TC-SABILL-001 @smoke superadmin reads plans, modules, pricing settings and sales requests', async () => {
    const sa = await createSuperAdmin();
    for (const p of ['/plans', '/modules', '/pricing-settings', '/sales-requests']) expectStatus(await as(sa.token).get('/api/superadmin/billing' + p), 200);
    const s = await as(sa.token).get('/api/superadmin/billing/pricing-settings');
    expect(s.body.settings).toMatchObject({ minSeats: 1, maxSeats: 500 });
  });

  it('TC-SABILL-002 @regression workspace owners and anonymous callers are refused', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/superadmin/billing/plans')).status).toBe(403);
    expect((await api().get('/api/superadmin/billing/plans')).status).toBe(401);
  });
});

describe('Public pricing (/api/v1/pricing, /api/public/pricing)', () => {
  it('TC-PRICE-001 @smoke pricing config is public on both mount paths', async () => {
    const a = await api().get('/api/v1/pricing/config');
    const b = await api().get('/api/public/pricing/config');
    expectStatus(a, 200);
    expectStatus(b, 200);
    expect(a.body.pricingVersion).toBe(b.body.pricingVersion);
    expect(a.body.seat).toMatchObject({ minSeats: 1, maxSeats: 500 });
    expect(a.body.modules.map((m: any) => m.key)).toContain('crm');
  });

  it('TC-PRICE-002 @regression calculate rejects a non-purchasable configuration with 422', async () => {
    const res = await api().post('/api/v1/pricing/calculate').send({});
    expect(res.status).toBe(422);
    expect(res.body.code).toBeTruthy();
  });

  it('TC-PRICE-003 @regression an unknown saved configuration is 404', async () => {
    const res = await api().get('/api/v1/pricing/configurations/65f0a0a0a0a0a0a0a0a0a0a0');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('CONFIGURATION_NOT_FOUND');
  });

  it('TC-PRICE-004 @regression sales requests validate name and email, then appear for superadmin', async () => {
    expect((await api().post('/api/v1/pricing/sales-requests').send({})).body.code).toBe('NAME_REQUIRED');
    expect((await api().post('/api/v1/pricing/sales-requests').send({ name: 'Priya', email: 'nope' })).body.code).toBe('INVALID_EMAIL');
    const ok = await api().post('/api/v1/pricing/sales-requests').send({ name: 'Priya Shah', email: 'priya@buyer.test', seats: 25, company: 'Buyer Co' });
    expect([200, 201]).toContain(ok.status);
    const sa = await createSuperAdmin();
    const list = await as(sa.token).get('/api/superadmin/billing/sales-requests');
    expect(list.body.salesRequests.map((r: any) => r.email)).toContain('priya@buyer.test');
  });

  it('TC-PRICE-005 @regression analytics events accept known types only', async () => {
    expect((await api().post('/api/v1/pricing/events').send({ type: 'calculator_viewed' })).status).toBe(202);
    const bad = await api().post('/api/v1/pricing/events').send({ type: 'drop_tables' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_EVENT');
  });
});
