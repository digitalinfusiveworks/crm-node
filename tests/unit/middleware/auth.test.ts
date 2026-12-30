/**
 * Unit tests for the auth/authorization middleware chain. TeamMember is
 * mocked so these run without a database; the same rules are re-verified
 * through real HTTP calls in tests/integration/rbac.test.ts.
 */
import jwt from 'jsonwebtoken';

const findById = jest.fn();
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { findById: (...a: any[]) => findById(...a) } }));

const userFindById = jest.fn();
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: (...a: any[]) => userFindById(...a) } }));
// requireAuth also looks up signed-out tokens and the one-person-at-a-time slot in MongoDB; both have their own tests.
jest.mock('../../../src/services/tokenRevocation', () => ({ isTokenRevoked: async () => false }));
jest.mock('../../../src/services/singleSession', () => ({
  ...jest.requireActual('../../../src/services/singleSession'),
  mayUseWorkspace: async () => true,
}));
beforeEach(() => { userFindById.mockImplementation(() => memberQuery({ passwordChangedAt: null })); });

import {
  requireAuth,
  requireOwner,
  requireMember,
  requireSuperAdmin,
  requireOwnerOrSuperAdmin,
  requireWorkspaceUser,
  requireAnyRole,
  requireOwnerOrTeamAccess,
  requireOwnerOrAdminAccess,
  requirePermission,
  hasModulePermission,
} from '../../../src/middleware/auth';

const SECRET = process.env.JWT_SECRET!;
const tokenFor = (payload: object, opts: jwt.SignOptions = {}) => jwt.sign(payload, SECRET, { expiresIn: '1h', ...opts });

/** A chainable stub for `TeamMember.findById(...).select(...).populate(...).lean()`. */
function memberQuery(doc: any) {
  const q: any = {
    select: () => q,
    populate: () => q,
    lean: () => Promise.resolve(doc),
    then: (res: any, rej: any) => Promise.resolve(doc).then(res, rej),
  };
  return q;
}

function run(mw: any, authHeader?: string) {
  const req: any = { headers: authHeader ? { authorization: authHeader } : {} };
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return new Promise<{ req: any; res: any; nextCalled: boolean }>((resolve) => {
    const next = () => resolve({ req, res, nextCalled: true });
    Promise.resolve(mw(req, res, next)).then(() => setImmediate(() => resolve({ req, res, nextCalled: false })));
  });
}

const OWNER = { id: 'owner1', accountType: 'owner' };
const MEMBER = { id: 'member1', accountType: 'member', invitedBy: 'owner1' };
const SUPER = { id: 'sa1', accountType: 'superadmin' };
const activeMember = (extra: any = {}) => ({ _id: 'member1', status: 'active', isDeleted: false, ...extra });

beforeEach(() => findById.mockReset());

describe('middleware/auth — requireAuth', () => {
  it('TC-UNIT-MW-001 rejects a missing Authorization header with 401', async () => {
    const { res, nextCalled } = await run(requireAuth);
    expect(nextCalled).toBe(false);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ message: 'No token provided' });
  });

  it('TC-UNIT-MW-002 rejects a non-Bearer scheme', async () => {
    const { res } = await run(requireAuth, `Basic ${tokenFor(OWNER)}`);
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it.each([
    ['garbage', 'Bearer not-a-jwt'],
    ['wrong secret', `Bearer ${jwt.sign(OWNER, 'other-secret')}`],
    ['expired', `Bearer ${jwt.sign({ ...OWNER, exp: Math.floor(Date.now() / 1000) - 10 }, SECRET)}`],
  ])('TC-UNIT-MW-003 rejects a %s token with 401', async (_l, header) => {
    const { res } = await run(requireAuth, header);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ message: 'Invalid or expired token' });
  });

  it('TC-UNIT-MW-004 owner token → workspaceId is the owner id', async () => {
    const { req, nextCalled } = await run(requireAuth, `Bearer ${tokenFor(OWNER)}`);
    expect(nextCalled).toBe(true);
    expect(req).toMatchObject({ userId: 'owner1', accountType: 'owner', workspaceId: 'owner1' });
  });

  it('TC-UNIT-MW-005 token without accountType defaults to owner (post-OTP token)', async () => {
    const { req } = await run(requireAuth, `Bearer ${tokenFor({ id: 'u9' })}`);
    expect(req).toMatchObject({ accountType: 'owner', workspaceId: 'u9' });
  });

  it('TC-UNIT-MW-006 member token → workspaceId is invitedBy, after a live status check', async () => {
    findById.mockReturnValue(memberQuery(activeMember()));
    const { req, nextCalled } = await run(requireAuth, `Bearer ${tokenFor(MEMBER)}`);
    expect(nextCalled).toBe(true);
    expect(req).toMatchObject({ userId: 'member1', accountType: 'member', workspaceId: 'owner1' });
    expect(findById).toHaveBeenCalledWith('member1');
  });

  it('TC-UNIT-MW-007 superadmin token has no workspace', async () => {
    const { req } = await run(requireAuth, `Bearer ${tokenFor(SUPER)}`);
    expect(req.workspaceId).toBeUndefined();
    expect(req.accountType).toBe('superadmin');
  });

  it.each([
    ['deleted member', null, 401, 'Account no longer exists'],
    ['soft-deleted member', activeMember({ isDeleted: true }), 401, 'Account no longer exists'],
    ['suspended member', activeMember({ status: 'suspended' }), 403, 'Your access has been suspended. Contact your workspace admin.'],
    ['archived member', activeMember({ status: 'archived' }), 403, 'This account has been archived.'],
  ])('TC-UNIT-MW-008 revokes a %s immediately (%s)', async (_l, doc, status, message) => {
    findById.mockReturnValue(memberQuery(doc));
    const { res, nextCalled } = await run(requireAuth, `Bearer ${tokenFor(MEMBER)}`);
    expect(nextCalled).toBe(false);
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledWith({ message });
  });
});

describe('middleware/auth — D-06 sessions end when the password changes', () => {
  it('rejects an owner token issued before the password was changed', async () => {
    const issued = Math.floor(Date.now() / 1000) - 120;
    userFindById.mockImplementation(() => memberQuery({ passwordChangedAt: new Date() }));
    const { res, nextCalled } = await run(requireAuth, `Bearer ${jwt.sign({ id: 'owner1', iat: issued }, SECRET, { expiresIn: '1h' })}`);
    expect(nextCalled).toBe(false);
    expect(res.status).toHaveBeenCalledWith(401);
  });
  it('accepts a token issued after the password change', async () => {
    userFindById.mockImplementation(() => memberQuery({ passwordChangedAt: new Date(Date.now() - 60_000) }));
    const { nextCalled } = await run(requireAuth, `Bearer ${tokenFor({ id: 'owner1' })}`);
    expect(nextCalled).toBe(true);
  });
});

describe('middleware/auth — account-type guards', () => {
  const cases: Array<[string, any, Record<string, boolean>]> = [
    ['owner', OWNER, { requireOwner: true, requireMember: false, requireSuperAdmin: false, requireOwnerOrSuperAdmin: true, requireWorkspaceUser: true, requireAnyRole: true }],
    ['member', MEMBER, { requireOwner: false, requireMember: true, requireSuperAdmin: false, requireOwnerOrSuperAdmin: false, requireWorkspaceUser: true, requireAnyRole: true }],
    ['superadmin', SUPER, { requireOwner: false, requireMember: false, requireSuperAdmin: true, requireOwnerOrSuperAdmin: true, requireWorkspaceUser: false, requireAnyRole: true }],
  ];
  const guards: Record<string, any> = {
    requireOwner, requireMember, requireSuperAdmin, requireOwnerOrSuperAdmin, requireWorkspaceUser, requireAnyRole,
  };

  for (const [label, payload, expectations] of cases) {
    for (const [guard, allowed] of Object.entries(expectations)) {
      it(`TC-UNIT-MW-010 ${guard} ${allowed ? 'allows' : 'blocks (403)'} a ${label}`, async () => {
        findById.mockReturnValue(memberQuery(activeMember()));
        const { res, nextCalled } = await run(guards[guard], `Bearer ${tokenFor(payload)}`);
        expect(nextCalled).toBe(allowed);
        if (!allowed) expect(res.status).toHaveBeenCalledWith(403);
      });
    }
  }

  it('TC-UNIT-MW-011 an unknown accountType is blocked by requireAnyRole', async () => {
    const { res } = await run(requireAnyRole, `Bearer ${tokenFor({ id: 'x', accountType: 'robot' })}`);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('middleware/auth — role-aware guards', () => {
  const memberWith = (accessLevel: string, permissions: any[] = []) =>
    activeMember({ role: { accessLevel }, permissions });

  it('TC-UNIT-MW-020 requireOwnerOrAdminAccess allows owner, Admin member; blocks Manager & superadmin', async () => {
    expect((await run(requireOwnerOrAdminAccess, `Bearer ${tokenFor(OWNER)}`)).nextCalled).toBe(true);

    findById.mockReturnValue(memberQuery(memberWith('Admin')));
    expect((await run(requireOwnerOrAdminAccess, `Bearer ${tokenFor(MEMBER)}`)).nextCalled).toBe(true);

    findById.mockReturnValue(memberQuery(memberWith('Manager', [{ module: 'team', permission: { read: true } }])));
    const blocked = await run(requireOwnerOrAdminAccess, `Bearer ${tokenFor(MEMBER)}`);
    expect(blocked.nextCalled).toBe(false);
    expect(blocked.res.status).toHaveBeenCalledWith(403);

    expect((await run(requireOwnerOrAdminAccess, `Bearer ${tokenFor(SUPER)}`)).res.status).toHaveBeenCalledWith(403);
  });

  it('TC-UNIT-MW-021 requireOwnerOrTeamAccess also allows a member with team:read', async () => {
    findById.mockReturnValue(memberQuery(memberWith('Executive', [{ module: 'team', permission: { read: true } }])));
    expect((await run(requireOwnerOrTeamAccess, `Bearer ${tokenFor(MEMBER)}`)).nextCalled).toBe(true);

    findById.mockReturnValue(memberQuery(memberWith('Executive', [{ module: 'leads', permission: { read: true } }])));
    expect((await run(requireOwnerOrTeamAccess, `Bearer ${tokenFor(MEMBER)}`)).res.status).toHaveBeenCalledWith(403);
  });

  it('TC-UNIT-MW-022 role-aware guards answer 500 if the member lookup fails', async () => {
    findById
      .mockReturnValueOnce(memberQuery(activeMember())) // requireAuth status check
      .mockImplementationOnce(() => { throw new Error('db down'); });
    const { res } = await run(requireOwnerOrAdminAccess, `Bearer ${tokenFor(MEMBER)}`);
    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('middleware/auth — requirePermission(module, action)', () => {
  const runPerm = (accountType: string, doc?: any) => {
    const req: any = { accountType, userId: 'member1' };
    const res: any = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    const next = jest.fn();
    if (doc !== undefined) findById.mockReturnValue(memberQuery(doc));
    return requirePermission('leads', 'delete')(req, res, next).then(() => ({ res, next }));
  };

  it('TC-UNIT-MW-030 owners and superadmins always pass without a DB lookup', async () => {
    expect((await runPerm('owner')).next).toHaveBeenCalled();
    expect((await runPerm('superadmin')).next).toHaveBeenCalled();
    expect(findById).not.toHaveBeenCalled();
  });

  it('TC-UNIT-MW-031 an Admin-level member passes regardless of module toggles', async () => {
    const { next } = await runPerm('member', { role: { accessLevel: 'Admin' }, permissions: [] });
    expect(next).toHaveBeenCalled();
  });

  it('TC-UNIT-MW-032 a member with the exact grant passes', async () => {
    const { next } = await runPerm('member', { role: { accessLevel: 'Executive' }, permissions: [{ module: 'leads', permission: { delete: true } }] });
    expect(next).toHaveBeenCalled();
  });

  it('TC-UNIT-MW-033 a member missing the action gets a descriptive 403', async () => {
    const { res, next } = await runPerm('member', { role: { accessLevel: 'Manager' }, permissions: [{ module: 'leads', permission: { read: true, delete: false } }] });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: "You don't have delete access to leads" });
  });

  it('TC-UNIT-MW-034 a member with no entry for the module gets 403', async () => {
    const { res } = await runPerm('member', { role: null, permissions: [] });
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('TC-UNIT-MW-035 a DB failure answers 500, not a silent pass', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    findById.mockImplementation(() => { throw new Error('db down'); });
    const { res, next } = await runPerm('member');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });
});

// The Module collection lowercases keys, so roles end up holding "salestargets" while routes ask for
// "salesTargets". These are the scenarios that used to answer 403 for a member who WAS granted access.
describe('middleware/auth — module keys ignore letter case', () => {
  const CAMEL = ['fieldSales', 'salesTargets', 'popupForms', 'contractsProposals', 'brandAssets', 'hireServices', 'performanceSettings', 'recruitmentOffers'];
  const member = (permissions: any[], accessLevel = 'Executive') => ({ role: { accessLevel }, permissions });
  const grant = (module: string, over: object = {}) => ({ module, permission: { read: true, write: true, update: true, delete: true, ...over } });

  const gate = async (module: string, action: any, doc: any) => {
    const req: any = { accountType: 'member', userId: 'member1' };
    const res: any = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    const next = jest.fn();
    findById.mockReturnValue(memberQuery(doc));
    await requirePermission(module, action)(req, res, next);
    return { res, next };
  };
  const has = (module: string, action: any, doc: any) => {
    findById.mockReturnValue(memberQuery(doc));
    return hasModulePermission({ accountType: 'member', userId: 'member1' } as any, module, action);
  };

  it.each(CAMEL)('TC-UNIT-MW-040 requirePermission("%s") passes for a member whose role stored it lowercase', async (key) => {
    const { next, res } = await gate(key, 'read', member([grant(key.toLowerCase())]));
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each(CAMEL)('TC-UNIT-MW-041 hasModulePermission("%s") agrees', async (key) => {
    expect(await has(key, 'write', member([grant(key.toLowerCase())]))).toBe(true);
  });

  it('TC-UNIT-MW-042 data saved in the camelCase spelling still works', async () => {
    expect((await gate('salesTargets', 'read', member([grant('salesTargets')]))).next).toHaveBeenCalled();
    expect(await has('salesTargets', 'read', member([grant('salesTargets')]))).toBe(true);
  });

  it('TC-UNIT-MW-043 any case counts: SALESTARGETS, SalesTargets, salestargets all mean the same module', async () => {
    for (const stored of ['SALESTARGETS', 'SalesTargets', 'salestargets']) {
      expect((await gate('salesTargets', 'read', member([grant(stored)]))).next).toHaveBeenCalled();
    }
  });

  it('TC-UNIT-MW-044 it still refuses what was not granted — the action matters, not just the module', async () => {
    const { res, next } = await gate('salesTargets', 'delete', member([grant('salestargets', { delete: false })]));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: "You don't have delete access to salesTargets" });
    expect(await has('salesTargets', 'delete', member([grant('salestargets', { delete: false })]))).toBe(false);
  });

  it('TC-UNIT-MW-045 a different module is NOT matched by accident (only case is ignored, nothing fuzzy)', async () => {
    for (const other of ['salestarget', 'sales', 'salestargetss', 'fieldsales ']) {
      expect((await gate('salesTargets', 'read', member([grant(other)]))).res.status).toHaveBeenCalledWith(403);
    }
    expect(await has('fieldSales', 'read', member([grant('salestargets')]))).toBe(false);
  });

  it('TC-UNIT-MW-046 if one module appears under two spellings, either granting is enough', async () => {
    const both = member([grant('fieldsales', { read: false }), grant('fieldSales', { read: true })]);
    expect((await gate('fieldSales', 'read', both)).next).toHaveBeenCalled();
  });

  it('TC-UNIT-MW-047 Admin members and owners are unchanged: they pass without any entry', async () => {
    expect((await gate('brandAssets', 'delete', member([], 'Admin'))).next).toHaveBeenCalled();
    expect(await has('brandAssets', 'delete', member([], 'Admin'))).toBe(true);
  });

  it('TC-UNIT-MW-048 requireOwnerOrTeamAccess reads team:read in any case too', async () => {
    findById.mockReturnValue(memberQuery(activeMember({ role: { accessLevel: 'Executive' }, permissions: [{ module: 'TEAM', permission: { read: true } }] })));
    expect((await run(requireOwnerOrTeamAccess, `Bearer ${tokenFor(MEMBER)}`)).nextCalled).toBe(true);
  });
});

