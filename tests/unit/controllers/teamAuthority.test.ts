/**
 * D-01 / D-03 regression: a member with team write/update (e.g. the default Manager role) must not be able to
 * grant Admin-level access or edit themselves; temp passwords set through updateMember must be stored hashed.
 * Models are mocked, so no database is needed.
 */
import bcrypt from 'bcryptjs';

const ADMIN = 'aaaaaaaaaaaaaaaaaaaaaaaa', MGR = 'bbbbbbbbbbbbbbbbbbbbbbbb', REP = 'cccccccccccccccccccccccc';
const mk = () => {
  const roles: Record<string, any> = {
    [ADMIN]: { _id: ADMIN, accessLevel: 'Admin', permissions: [] },
    [MGR]: { _id: MGR, accessLevel: 'Manager', permissions: [] },
    [REP]: { _id: REP, accessLevel: 'Executive', permissions: [] },
  };
  const members: Record<string, any> = {
    meMgr: { _id: 'meMgr', role: roles[MGR], invitedBy: 'ws', status: 'active', accessType: 'role', permissions: [] },
    otherRep: { _id: 'otherRep', role: REP, invitedBy: 'ws', status: 'active', accessType: 'role', permissions: [] },
    theAdmin: { _id: 'theAdmin', role: ADMIN, invitedBy: 'ws', status: 'active', accessType: 'role', permissions: [] },
  };
  return { roles, members };
};
const { roles, members } = mk();
const chain = (v: any) => { const c: any = { select: () => c, populate: () => c, lean: async () => v, then: (r: any) => Promise.resolve(v).then(r) }; return c; };
const updateSpy = jest.fn();

jest.mock('../../../src/models/TeamMember', () => ({
  __esModule: true,
  default: {
    findById: jest.fn((id: string) => chain(id === 'meMgr' ? { ...members.meMgr } : members[id] ?? null)),
    findOne: jest.fn((q: any) => { const m = members[q._id]; return chain(m ? { ...m, role: m.role?._id ?? m.role } : null); }),
    findOneAndUpdate: jest.fn((...a: any[]) => { updateSpy(...a); return chain({ _id: a[0]._id }); }),
    exists: jest.fn(async (q: any) => (q?.invitedBy?.$ne ? null : true)),
    create: jest.fn(async (d: any) => ({ _id: 'new', ...d })),
  },
}));
jest.mock('../../../src/models/Role', () => ({
  __esModule: true,
  ACCESS_LEVELS: ['Admin', 'Manager', 'Executive'],
  default: {
    findOne: jest.fn((q: any) => chain(roles[q._id] ?? null)),
    create: jest.fn(async (d: any) => ({ _id: 'newrole', ...d })),
    findOneAndUpdate: jest.fn(() => chain({ _id: 'r', permissions: [], name: 'r' })),
  },
}));
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: jest.fn(() => chain(null)), exists: jest.fn(async () => null) } }));
jest.mock('../../../src/services/employeeAccess', () => ({ validateAccessInput: jest.fn(), issueEmployeeAccess: jest.fn(async () => ({ method: 'link' })) }));
jest.mock('../../../src/config/modules', () => ({ normalizePermissions: jest.fn(async (p: any) => p || []) }));
jest.mock('../../../src/config/roles', () => ({ seedDefaultRolesForWorkspace: jest.fn() }));
jest.mock('../../../src/controllers/leave', () => ({ createBalancesForNewMember: jest.fn() }));
jest.mock('../../../src/services/leaveBalanceService', () => ({ ensureBalancesForMember: jest.fn() }));
jest.mock('../../../src/services/notificationService', () => ({ createActivityNotification: jest.fn() }));
jest.mock('../../../src/services/entitlementService', () => ({ assertSeatAvailable: jest.fn(), SeatLimitError: class extends Error {} }));

import { inviteMember, updateMember, suspendMember, archiveMember } from '../../../src/controllers/team';
import { createRole, updateRole } from '../../../src/controllers/role';

const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const asManager = (body: any = {}, params: any = {}) => ({ body, params, accountType: 'member', userId: 'meMgr', workspaceId: 'ws' } as any);
const asOwner = (body: any = {}, params: any = {}) => ({ body, params, accountType: 'owner', userId: 'ws', workspaceId: 'ws' } as any);
const code = (r: any) => r.status.mock.calls[0]?.[0];

beforeEach(() => { updateSpy.mockClear(); });

describe('D-01 Admin escalation is blocked for non-admins', () => {
  it('manager cannot promote themselves to an Admin-level role (PUT /team/:id)', async () => {
    const r = res(); await updateMember(asManager({ role: ADMIN }, { id: 'meMgr' }), r);
    expect(code(r)).toBe(403); expect(updateSpy).not.toHaveBeenCalled();
  });
  it('manager cannot edit their own role or permissions at all', async () => {
    const r = res(); await updateMember(asManager({ role: REP }, { id: 'meMgr' }), r);
    expect(code(r)).toBe(403); expect(updateSpy).not.toHaveBeenCalled();
  });
  it('manager cannot promote someone else to an Admin-level role', async () => {
    const r = res(); await updateMember(asManager({ role: ADMIN }, { id: 'otherRep' }), r);
    expect(code(r)).toBe(403); expect(updateSpy).not.toHaveBeenCalled();
  });
  it('manager cannot edit, suspend or archive an existing Admin-level member', async () => {
    for (const fn of [updateMember, suspendMember, archiveMember]) {
      const r = res(); await fn(asManager({ name: 'x' }, { id: 'theAdmin' }), r);
      expect(code(r)).toBe(403);
    }
  });
  it('manager cannot invite a member straight into an Admin-level role', async () => {
    const r = res(); await inviteMember(asManager({ name: 'Nina Roy', email: 'nina@example.com', role: ADMIN, accessType: 'role' }), r);
    expect(code(r)).toBe(403);
  });
  it('manager cannot create an Admin-level role, or turn a role into one', async () => {
    let r = res(); await createRole(asManager({ name: 'Boss', accessLevel: 'Admin' }), r); expect(code(r)).toBe(403);
    r = res(); await updateRole(asManager({ accessLevel: 'Admin' }, { id: REP }), r); expect(code(r)).toBe(403);
  });
  it('manager cannot edit an Admin-level role or the role they hold', async () => {
    let r = res(); await updateRole(asManager({ name: 'Renamed' }, { id: ADMIN }), r); expect(code(r)).toBe(403);
    r = res(); await updateRole(asManager({ name: 'Renamed' }, { id: MGR }), r); expect(code(r)).toBe(403);
  });
  it('manager can still manage ordinary (non-Admin) members and roles', async () => {
    const r = res(); await updateMember(asManager({ name: 'New Name' }, { id: 'otherRep' }), r);
    expect(code(r)).not.toBe(403); expect(updateSpy).toHaveBeenCalled();
    const r2 = res(); await createRole(asManager({ name: 'Support', accessLevel: 'Executive' }), r2);
    expect(code(r2)).toBe(201);
  });
  it('the workspace owner can still assign Admin-level roles', async () => {
    const r = res(); await updateMember(asOwner({ role: ADMIN }, { id: 'otherRep' }), r);
    expect(code(r)).not.toBe(403); expect(updateSpy).toHaveBeenCalled();
    const r2 = res(); await createRole(asOwner({ name: 'Boss', accessLevel: 'Admin' }), r2); expect(code(r2)).toBe(201);
  });
});

describe('D-03 temp password set via updateMember is stored hashed', () => {
  it('never persists the plain text', async () => {
    const r = res(); await updateMember(asOwner({ tempPassword: 'Plain#Pass1', credentialType: 'password' }, { id: 'otherRep' }), r);
    const saved = updateSpy.mock.calls[0][1].tempPassword;
    expect(saved).not.toBe('Plain#Pass1');
    expect(await bcrypt.compare('Plain#Pass1', saved)).toBe(true);
  });
});

describe('invite validation and delivery (D-02, D-05, D-08, D-16)', () => {
  const good = { name: 'Nina Roy', email: 'nina@example.com', role: REP, accessType: 'role' };
  it('rejects a malformed email, a too-short name and a non-ObjectId role with 400', async () => {
    for (const bad of [{ email: 'not-an-email' }, { name: 'N' }, { role: 'rep' }, { role: { $ne: '' } }, { permissions: 'all' }]) {
      const r = res(); await inviteMember(asOwner({ ...good, ...bad }), r); expect(code(r)).toBe(400);
    }
  });
  it('refuses an email that already belongs to an owner or to another workspace (409)', async () => {
    const User = require('../../../src/models/User').default;
    User.exists.mockResolvedValueOnce({ _id: 'someOwner' });
    const r = res(); await inviteMember(asOwner(good), r); expect(code(r)).toBe(409);
  });
  it('actually issues the credentials (email link / hashed password) after creating the member', async () => {
    const { issueEmployeeAccess } = require('../../../src/services/employeeAccess');
    const r = res(); await inviteMember(asOwner(good), r);
    expect(code(r)).toBe(201); expect(issueEmployeeAccess).toHaveBeenCalled();
  });
});

describe('reporting lines cannot loop (D-15)', () => {
  const A = '1'.repeat(24), B = '2'.repeat(24);
  beforeEach(() => {
    members[A] = { _id: A, role: REP, invitedBy: 'ws', status: 'active', accessType: 'role', permissions: [] };
    members[B] = { _id: B, role: REP, invitedBy: 'ws', status: 'active', accessType: 'role', permissions: [], reportingManager: A, reportingManagerModel: 'TeamMember' };
  });
  it('rejects reporting to yourself or to someone who reports to you', async () => {
    let r = res(); await updateMember(asOwner({ reportingManager: A, reportingManagerModel: 'TeamMember' }, { id: A }), r);
    expect(code(r)).toBe(400);
    r = res(); await updateMember(asOwner({ reportingManager: B, reportingManagerModel: 'TeamMember' }, { id: A }), r); // B already reports to A
    expect(code(r)).toBe(400);
  });
  it('allows a normal reporting line', async () => {
    const r = res(); await updateMember(asOwner({ reportingManager: A, reportingManagerModel: 'TeamMember' }, { id: B }), r);
    expect(code(r)).not.toBe(400); expect(updateSpy).toHaveBeenCalled();
  });
});
