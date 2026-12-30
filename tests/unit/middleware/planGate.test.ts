/**
 * middleware/planGate — module / feature gating by URL: never-gated paths,
 * token handling, strict module lock for paid workspaces, expired plans,
 * free-plan feature locks, and fail-closed on entitlement errors.
 */
import jwt from 'jsonwebtoken';
jest.mock('../../../src/services/entitlementService', () => ({
  ...jest.requireActual('../../../src/services/entitlementService'),
  getEntitlements: jest.fn(),
}));
jest.mock('../../../src/services/workspaceSwitch', () => ({
  ...jest.requireActual('../../../src/services/workspaceSwitch'),
  offFor: jest.fn().mockResolvedValue([]),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const offFor = require('../../../src/services/workspaceSwitch').offFor as jest.Mock;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const getEntitlements = require('../../../src/services/entitlementService').getEntitlements as jest.Mock;
import { planGate, gateDecision } from '../../../src/middleware/planGate';

const ent = (o: any = {}) => ({ features: [], modules: [], paid: false, state: 'free', tier: 'free', planName: 'Free Forever', ...o });
const token = (p: any) => `Bearer ${jwt.sign(p, process.env.JWT_SECRET!)}`;

function run(path: string, opts: { method?: string; auth?: string; body?: any } = {}) {
  const req: any = { path, method: opts.method || 'GET', headers: opts.auth ? { authorization: opts.auth } : {}, body: opts.body };
  const res: any = { statusCode: 200, body: undefined, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
  const next = jest.fn();
  return planGate(req, res, next).then(() => ({ res, next }));
}

describe('middleware/planGate', () => {
  const spy = getEntitlements;
  beforeEach(() => { process.env.ENFORCE_PLAN_LIMITS = 'true'; spy.mockReset(); spy.mockResolvedValue(ent()); });
  afterEach(() => { process.env.ENFORCE_PLAN_LIMITS = 'false'; jest.restoreAllMocks(); });

  it('TC-MW-GATE-001 does nothing when plan limits are not enforced', async () => {
    process.env.ENFORCE_PLAN_LIMITS = 'false';
    const { next } = await run('/api/search', { auth: token({ id: 'w1', accountType: 'owner' }) });
    expect(next).toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });

  it.each(['/health', '/api/auth/login', '/api/billing/me', '/api/superadmin/x', '/api/public/forms/1', '/not-api', '/api/team'])(
    'TC-MW-GATE-002 %s is never gated', async (path) => {
      const { next } = await run(path, { auth: token({ id: 'w1', accountType: 'owner' }) });
      expect(next).toHaveBeenCalled();
      expect(spy).not.toHaveBeenCalled();
    });

  it('TC-MW-GATE-003 missing / invalid tokens and super admins pass through (the router authenticates)', async () => {
    expect((await run('/api/search')).next).toHaveBeenCalled();
    expect((await run('/api/search', { auth: 'Bearer junk' })).next).toHaveBeenCalled();
    expect((await run('/api/search', { auth: token({ id: 'sa', accountType: 'superadmin' }) })).next).toHaveBeenCalled();
    expect((await run('/api/search', { auth: token({ id: 'm1', accountType: 'member' }) })).next).toHaveBeenCalled(); // no invitedBy
    expect(spy).not.toHaveBeenCalled();
  });

  it('TC-MW-GATE-004 a free workspace is refused a paid feature with FEATURE_NOT_IN_PLAN; members are checked against their workspace', async () => {
    const { res, next } = await run('/api/search', { auth: token({ id: 'm1', accountType: 'member', invitedBy: 'w1' }) });
    expect(next).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledWith('w1');
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'FEATURE_NOT_IN_PLAN', feature: 'globalSearch', module: null });
  });

  it('TC-MW-GATE-005 included features are allowed', async () => {
    spy.mockResolvedValue(ent({ features: ['globalSearch'] }) as any);
    expect((await run('/api/search', { auth: token({ id: 'w1', accountType: 'owner' }) })).next).toHaveBeenCalled();
  });

  it('TC-MW-GATE-006 fails closed with 503 when entitlements cannot be read', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    spy.mockRejectedValue(new Error('db down'));
    const { res } = await run('/api/search', { auth: token({ id: 'w1', accountType: 'owner' }) });
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('ENTITLEMENT_UNAVAILABLE');
  });

  it('TC-MW-GATE-008 a part switched off for the platform is closed even when plan limits are not enforced', async () => {
    process.env.ENFORCE_PLAN_LIMITS = 'false';
    offFor.mockResolvedValueOnce(['crm.forms']);
    const { res, next } = await run('/api/forms', { auth: token({ id: 'w1', accountType: 'owner' }) });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'MODULE_DISABLED', module: 'crm.forms' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('TC-MW-GATE-007 gateDecision: strict module lock, expired plan and missing module messages', () => {
    const crmPath = { method: 'GET', path: '/api/leads' };
    expect(gateDecision(crmPath, ent({ paid: true, modules: ['hr'] }) as any)).toMatchObject({ allow: false, body: { code: 'MODULE_NOT_IN_PLAN', module: 'crm' } });
    expect(gateDecision(crmPath, ent({ paid: true, modules: ['crm'] }) as any)).toEqual({ allow: true });
    expect(gateDecision(crmPath, ent({ paid: true, modules: [], strictModules: false }) as any)).toEqual({ allow: true });
    const clients = { method: 'GET', path: '/api/clients' };
    expect(gateDecision(clients, ent({ state: 'expired' }) as any)).toMatchObject({ body: { code: 'SUBSCRIPTION_EXPIRED', message: expect.stringMatching(/expired/) } });
    const missing = gateDecision(clients, ent({ paid: true, modules: ['hr'], strictModules: false }) as any) as any;
    expect(missing.body).toMatchObject({ code: 'MODULE_NOT_IN_PLAN', feature: 'clients', module: 'clients' });
    expect(gateDecision({ method: 'GET', path: '/api/team' }, ent() as any)).toEqual({ allow: true });
    expect(gateDecision({ method: 'GET', path: '/api/files/upload-url' }, ent() as any)).toEqual({ allow: true }); // uploads gated on POST only
    expect((gateDecision({ method: 'POST', path: '/api/files/upload-url' }, ent() as any) as any).body.feature).toBe('attachments');
  });
});
