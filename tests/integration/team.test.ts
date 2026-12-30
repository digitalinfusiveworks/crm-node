/**
 * Team module — invite, list, update, lifecycle (suspend/activate/archive/delete),
 * reporting managers and workspace isolation.
 */
import TeamMember from '../../src/models/TeamMember';
import LeaveBalance from '../../src/models/LeaveBalance';
import { api, as } from '../helpers/api';
import { ensureEarnedLeaveType } from '../../src/controllers/leave';
import { createOwner, createMember, createRole, missingId, FULL, READ_ONLY } from '../helpers/factories';
import { uniqueEmail, DEFAULT_PASSWORD } from '../helpers/data';

async function setup() {
  const owner = await createOwner();
  const role = await createRole(owner.id, { name: 'Sales Rep', permissions: { leads: FULL, deals: READ_ONLY } });
  return { owner, role };
}

const invitePayload = (roleId: string, extra: Record<string, any> = {}) => ({
  name: 'Neha Verma',
  email: uniqueEmail('invite'),
  role: roleId,
  accessType: 'role',
  credentialType: 'password',
  tempPassword: 'Temp#12345',
  ...extra,
});

describe('Team — invite (POST /api/team/invite)', () => {
  it('TC-TEAM-001 @smoke owner invites a member who inherits the role permissions', async () => {
    const { owner, role } = await setup();
    const res = await as(owner.token).post('/api/team/invite').send(invitePayload(String(role._id)));
    expect(res.status).toBe(201);
    expect(res.body.member).toMatchObject({ name: 'Neha Verma', status: 'pending', accessType: 'role', firstLogin: true });
    const perms = Object.fromEntries(res.body.member.permissions.map((p: any) => [p.module, p.permission]));
    expect(perms.leads).toEqual({ read: true, write: true, update: true, delete: true });
    expect(perms.deals).toEqual({ read: true, write: false, update: false, delete: false });
    expect(perms.billing).toEqual({ read: false, write: false, update: false, delete: false }); // normalized to every module
  });

  it('TC-TEAM-002 the invited member can log in with the temp password (hashed at rest)', async () => {
    const { owner, role } = await setup();
    const payload = invitePayload(String(role._id));
    await as(owner.token).post('/api/team/invite').send(payload).expect(201);
    const stored = await TeamMember.findOne({ email: payload.email });
    expect(stored!.tempPassword).not.toBe('Temp#12345');
    const login = await api().post('/api/auth/login').send({ email: payload.email, password: 'Temp#12345' });
    expect(login.status).toBe(200);
    expect(login.body.user.accountType).toBe('member');
  });

  it('TC-TEAM-003 creates a leave balance per active leave type (Earned Leave gets the first monthly share at once)', async () => {
    const { owner, role } = await setup();
    await ensureEarnedLeaveType(owner.id);
    const res = await as(owner.token).post('/api/team/invite').send(invitePayload(String(role._id))).expect(201);
    const balances = await LeaveBalance.find({ teamMemberId: res.body.member._id });
    expect(balances).toHaveLength(1);
    expect(balances[0].toObject()).toMatchObject({ allocated: 1, used: 0, year: new Date().getFullYear() });
  });

  it('TC-TEAM-004 custom access uses the supplied permissions instead of the role', async () => {
    const { owner, role } = await setup();
    const res = await as(owner.token).post('/api/team/invite').send(
      invitePayload(String(role._id), { accessType: 'custom', permissions: [{ module: 'clients', permission: { read: true } }] }),
    );
    expect(res.status).toBe(201);
    const perms = Object.fromEntries(res.body.member.permissions.map((p: any) => [p.module, p.permission]));
    expect(perms.clients.read).toBe(true);
    expect(perms.leads.read).toBe(false);
  });

  it.each([
    [{ name: undefined }, 'name, email, role and accessType are required'],
    [{ accessType: 'admin' }, 'accessType must be "role" or "custom"'],
    [{ role: missingId() }, 'role not found in your workspace'],
    [{ reportingManager: missingId() }, 'reportingManagerModel must be "User" or "TeamMember" when reportingManager is set'],
    [{ reportingManager: missingId(), reportingManagerModel: 'User' }, 'reportingManager User must be the workspace owner'],
    [{ reportingManager: missingId(), reportingManagerModel: 'TeamMember' }, 'reportingManager not found in your team'],
  ])('TC-TEAM-005 validation: %j → 400', async (override, message) => {
    const { owner, role } = await setup();
    const res = await as(owner.token).post('/api/team/invite').send(invitePayload(String(role._id), override));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-TEAM-006 rejects a duplicate email in the same workspace with 409', async () => {
    const { owner, role } = await setup();
    const payload = invitePayload(String(role._id));
    await as(owner.token).post('/api/team/invite').send(payload).expect(201);
    const dup = await as(owner.token).post('/api/team/invite').send({ ...payload, email: payload.email.toUpperCase() });
    expect(dup.status).toBe(409);
  });

  it('TC-TEAM-007 one email, one login: it cannot be invited by a second workspace, or be an owner (D-05)', async () => {
    const a = await setup();
    const b = await setup();
    const email = uniqueEmail('shared');
    await as(a.owner.token).post('/api/team/invite').send(invitePayload(String(a.role._id), { email })).expect(201);
    expect((await as(b.owner.token).post('/api/team/invite').send(invitePayload(String(b.role._id), { email }))).status).toBe(409);
    expect((await as(b.owner.token).post('/api/team/invite').send(invitePayload(String(b.role._id), { email: a.owner.email }))).status).toBe(409);
  });

  it('TC-TEAM-012 D-01: a Manager with team write/update cannot create Admin access for themselves or others', async () => {
    const { owner, role } = await setup();
    const adminRole = await createRole(owner.id, { name: "Boss", accessLevel: "Admin" });
    const mgr = await createMember(owner, { accessLevel: 'Manager', permissions: { team: { read: true, write: true, update: true } } });
    const other = await createMember(owner);
    const put = (id: string, body: any) => as(mgr.token).put(`/api/team/${id}`).send(body);
    expect((await put(mgr.id, { role: String(adminRole._id) })).status).toBe(403);
    expect((await put(other.id, { role: String(adminRole._id) })).status).toBe(403);
    expect((await as(mgr.token).post('/api/roles').send({ name: 'Super', accessLevel: 'Admin' })).status).toBe(403);
    expect((await as(mgr.token).put(`/api/roles/${role._id}`).send({ accessLevel: 'Admin' })).status).toBe(403);
    expect((await as(owner.token).put(`/api/team/${other.id}`).send({ role: String(adminRole._id) })).status).toBe(200); // owner still can
  });

  it('TC-TEAM-013 D-03: a temp password set through PUT /team/:id is hashed and works for login', async () => {
    const { owner } = await setup();
    const m = await createMember(owner);
    const res = await as(owner.token).put(`/api/team/${m.id}`).send({ credentialType: 'password', tempPassword: 'Temp#98765' });
    expect(res.status).toBe(200);
    const stored = await TeamMember.findById(m.id);
    expect(stored!.tempPassword).not.toBe('Temp#98765');
    expect((await api().post('/api/auth/login').send({ email: m.email, password: 'Temp#98765' })).status).toBe(200);
  });

  it('TC-TEAM-014 weak temp passwords and malformed ids are clean 400s, not 500s (D-08, D-16)', async () => {
    const { owner, role } = await setup();
    expect((await as(owner.token).post('/api/team/invite').send(invitePayload(String(role._id), { tempPassword: 'abc' }))).status).toBe(400);
    expect((await as(owner.token).post('/api/team/invite').send(invitePayload('not-an-id'))).status).toBe(400);
    expect((await as(owner.token).put('/api/team/not-an-id').send({ name: 'Zed Zed' })).status).toBe(400);
    expect((await as(owner.token).post('/api/roles').send({ name: { $ne: '' } })).status).toBe(400);
  });

  it("TC-TEAM-008 cannot assign another workspace's role", async () => {
    const a = await setup();
    const b = await setup();
    const res = await as(a.owner.token).post('/api/team/invite').send(invitePayload(String(b.role._id)));
    expect(res.status).toBe(400);
  });

  it('TC-TEAM-009 accepts the owner or an existing member as reporting manager', async () => {
    const { owner, role } = await setup();
    const mgr = await createMember(owner);
    expect((await as(owner.token).post('/api/team/invite').send(invitePayload(String(role._id), { reportingManager: owner.id, reportingManagerModel: 'User' }))).status).toBe(201);
    expect((await as(owner.token).post('/api/team/invite').send(invitePayload(String(role._id), { reportingManager: mgr.id, reportingManagerModel: 'TeamMember' }))).status).toBe(201);
  });

  it('TC-TEAM-010 RBAC: member needs team:write to invite', async () => {
    const { owner, role } = await setup();
    const reader = await createMember(owner, { permissions: { team: READ_ONLY } });
    const writer = await createMember(owner, { permissions: { team: { read: true, write: true } } });
    expect((await as(reader.token).post('/api/team/invite').send(invitePayload(String(role._id)))).status).toBe(403);
    expect((await as(writer.token).post('/api/team/invite').send(invitePayload(String(role._id)))).status).toBe(201);
  });

  it('TC-TEAM-011 unauthenticated → 401', async () => {
    expect((await api().post('/api/team/invite').send({})).status).toBe(401);
  });
});

describe('Team — list (GET /api/team)', () => {
  it('TC-TEAM-020 returns the owner plus non-deleted members, newest first, without passwords', async () => {
    const { owner } = await setup();
    const m1 = await createMember(owner, { name: 'First' });
    const m2 = await createMember(owner, { name: 'Second' });
    const gone = await createMember(owner, { name: 'Gone' });
    await TeamMember.updateOne({ _id: gone.id }, { isDeleted: true });

    const res = await as(owner.token).get('/api/team');
    expect(res.status).toBe(200);
    expect(res.body.owner).toMatchObject({ email: owner.email });
    const ids = res.body.members.map((m: any) => m._id);
    expect(ids).toEqual(expect.arrayContaining([m1.id, m2.id]));
    expect(ids).not.toContain(gone.id);
    expect(JSON.stringify(res.body)).not.toContain('tempPassword');
  });

  it('TC-TEAM-021 is isolated per workspace', async () => {
    const a = await setup();
    const b = await setup();
    await createMember(b.owner);
    const res = await as(a.owner.token).get('/api/team').expect(200);
    expect(res.body.members).toHaveLength(0);
  });

  it('TC-TEAM-022 a member without team:read gets 403', async () => {
    const { owner } = await setup();
    const m = await createMember(owner, { permissions: { leads: READ_ONLY } });
    expect((await as(m.token).get('/api/team')).status).toBe(403);
  });
});

describe('Team — update (PUT /api/team/:id)', () => {
  it('TC-TEAM-030 renames and re-roles a member; role-based permissions follow the new role', async () => {
    const { owner } = await setup();
    const m = await createMember(owner);
    const viewer = await createRole(owner.id, { name: 'Viewer X', permissions: { reports: READ_ONLY } });
    const res = await as(owner.token).put(`/api/team/${m.id}`).send({ name: 'Renamed', role: String(viewer._id) });
    expect(res.status).toBe(200);
    expect(res.body.member.name).toBe('Renamed');
    const perms = Object.fromEntries(res.body.member.permissions.map((p: any) => [p.module, p.permission]));
    expect(perms.reports.read).toBe(true);
  });

  it('TC-TEAM-031 notifies the member when their access changes', async () => {
    const { owner } = await setup();
    const m = await createMember(owner);
    await as(owner.token).put(`/api/team/${m.id}`).send({ accessType: 'custom', permissions: [{ module: 'leads', permission: { read: true } }] }).expect(200);
    const list = await as(m.token).get('/api/notifications').expect(200);
    expect(JSON.stringify(list.body)).toContain('Your role or permissions changed');
  });

  it('TC-TEAM-032 sets and clears the reporting manager', async () => {
    const { owner } = await setup();
    const m = await createMember(owner);
    await as(owner.token).put(`/api/team/${m.id}`).send({ reportingManager: owner.id, reportingManagerModel: 'User' }).expect(200);
    expect(String((await TeamMember.findById(m.id))!.reportingManager)).toBe(owner.id);
    await as(owner.token).put(`/api/team/${m.id}`).send({ reportingManager: null }).expect(200);
    expect((await TeamMember.findById(m.id))!.reportingManager).toBeNull();
  });

  it('TC-TEAM-033 404 for an unknown / other-workspace member; 400 for a bad accessType', async () => {
    const a = await setup();
    const b = await setup();
    const other = await createMember(b.owner);
    expect((await as(a.owner.token).put(`/api/team/${missingId()}`).send({ name: 'x' })).status).toBe(404);
    expect((await as(a.owner.token).put(`/api/team/${other.id}`).send({ name: 'x' })).status).toBe(404);
    const mine = await createMember(a.owner);
    expect((await as(a.owner.token).put(`/api/team/${mine.id}`).send({ accessType: 'super' })).status).toBe(400);
  });
});

describe('Team — member lifecycle', () => {
  it('TC-TEAM-040 @smoke active → suspended → active → archived → deleted', async () => {
    const { owner } = await setup();
    const m = await createMember(owner);
    const suspend = await as(owner.token).patch(`/api/team/${m.id}/suspend`);
    expect(suspend.status).toBe(200);
    expect(suspend.body.member.status).toBe('suspended');

    const activate = await as(owner.token).patch(`/api/team/${m.id}/activate`);
    expect(activate.body).toMatchObject({ message: 'Access activated', member: { status: 'active' } });

    const archive = await as(owner.token).patch(`/api/team/${m.id}/archive`);
    expect(archive.body.member.status).toBe('archived');

    const del = await as(owner.token).delete(`/api/team/${m.id}`);
    expect(del.status).toBe(200);
    expect((await TeamMember.findById(m.id))!.isDeleted).toBe(true);
  });

  it('TC-TEAM-041 suspension revokes an already-issued token immediately', async () => {
    const { owner } = await setup();
    const m = await createMember(owner);
    await as(m.token).get('/api/auth/me').expect(200);
    await as(owner.token).patch(`/api/team/${m.id}/suspend`).expect(200);
    const res = await as(m.token).get('/api/auth/me');
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Your access has been suspended. Contact your workspace admin.');
  });

  it('TC-TEAM-042 deleting a member revokes their token (401)', async () => {
    const { owner } = await setup();
    const m = await createMember(owner, { status: 'pending' });
    await as(owner.token).delete(`/api/team/${m.id}`).expect(200);
    expect((await as(m.token).get('/api/auth/me')).status).toBe(401);
  });

  it('TC-TEAM-043 restoring an archived member says "Member restored"', async () => {
    const { owner } = await setup();
    const m = await createMember(owner, { status: 'archived' });
    const res = await as(owner.token).patch(`/api/team/${m.id}/activate`).expect(200);
    expect(res.body.message).toBe('Member restored');
  });

  it.each([
    ['suspend', 'pending'],
    ['suspend', 'suspended'],
    ['activate', 'active'],
    ['activate', 'pending'],
    ['archive', 'pending'],
    ['archive', 'archived'],
  ])('TC-TEAM-044 cannot %s a %s member (400)', async (action, status) => {
    const { owner } = await setup();
    const m = await createMember(owner, { status: status as any });
    expect((await as(owner.token).patch(`/api/team/${m.id}/${action}`)).status).toBe(400);
  });

  it('TC-TEAM-045 only archived or pending members can be deleted', async () => {
    const { owner } = await setup();
    const m = await createMember(owner, { status: 'active' });
    const res = await as(owner.token).delete(`/api/team/${m.id}`);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Archive this member first/);
  });

  it('TC-TEAM-046 delete is owner-only — even an Admin member gets 403', async () => {
    const { owner } = await setup();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    const m = await createMember(owner, { status: 'archived' });
    expect((await as(admin.token).delete(`/api/team/${m.id}`)).status).toBe(403);
  });

  it('TC-TEAM-047 a deleted email can be re-invited', async () => {
    const { owner, role } = await setup();
    const m = await createMember(owner, { status: 'pending' });
    await as(owner.token).delete(`/api/team/${m.id}`).expect(200);
    const res = await as(owner.token).post('/api/team/invite').send(invitePayload(String(role._id), { email: m.email }));
    expect(res.status).toBe(201);
  });

  it('TC-TEAM-048 lifecycle actions 404 for unknown ids', async () => {
    const { owner } = await setup();
    for (const action of ['suspend', 'activate', 'archive']) {
      expect((await as(owner.token).patch(`/api/team/${missingId()}/${action}`)).status).toBe(404);
    }
    expect((await as(owner.token).delete(`/api/team/${missingId()}`)).status).toBe(404);
  });

  it('TC-TEAM-049 a suspended member cannot log in again until reactivated', async () => {
    const { owner } = await setup();
    const m = await createMember(owner);
    await as(owner.token).patch(`/api/team/${m.id}/suspend`).expect(200);
    expect((await api().post('/api/auth/login').send({ email: m.email, password: DEFAULT_PASSWORD })).status).toBe(403);
    await as(owner.token).patch(`/api/team/${m.id}/activate`).expect(200);
    expect((await api().post('/api/auth/login').send({ email: m.email, password: DEFAULT_PASSWORD })).status).toBe(200);
  });
});
