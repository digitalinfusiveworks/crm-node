/**
 * Roles module — default role seeding, CRUD, accessLevel validation,
 * permission propagation to members, deletion guard.
 */
import TeamMember from '../../src/models/TeamMember';
import Role from '../../src/models/Role';
import { api, as } from '../helpers/api';
import { createOwner, createMember, createRole, missingId, READ_ONLY } from '../helpers/factories';

const permOf = (role: any, module: string) => role.permissions.find((p: any) => p.module === module)?.permission;

describe('Roles (/api/roles)', () => {
  it('TC-ROLE-001 @smoke first list seeds the five default roles once', async () => {
    const owner = await createOwner();
    const first = await as(owner.token).get('/api/roles');
    expect(first.status).toBe(200);
    expect(first.body.roles.map((r: any) => r.name)).toEqual(['Admin', 'Manager', 'Rep', 'Marketing', 'Viewer']);
    expect(first.body.roles.every((r: any) => r.isDefault)).toBe(true);
    await as(owner.token).get('/api/roles').expect(200);
    expect(await Role.countDocuments({ workspaceId: owner.id })).toBe(5);
  });

  it('TC-ROLE-002 default role templates grant the documented access', async () => {
    const owner = await createOwner();
    const { body } = await as(owner.token).get('/api/roles');
    const byName = Object.fromEntries(body.roles.map((r: any) => [r.name, r]));
    expect(byName.Admin.accessLevel).toBe('Admin');
    expect(byName.Admin.permissions.every((p: any) => p.permission.read && p.permission.delete)).toBe(true);
    expect(byName.Manager.accessLevel).toBe('Manager');
    expect(permOf(byName.Manager, 'leads')).toEqual({ read: true, write: true, update: true, delete: false });
    expect(permOf(byName.Viewer, 'deals')).toEqual({ read: true, write: false, update: false, delete: false });
    expect(permOf(byName.Viewer, 'billing')).toEqual({ read: false, write: false, update: false, delete: false });
  });

  it('TC-ROLE-003 creates a custom role (default accessLevel Executive, permissions normalized)', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/roles').send({ name: 'Support Agent', permissions: [{ module: 'support', permission: { read: true, write: true } }] });
    expect(res.status).toBe(201);
    expect(res.body.role).toMatchObject({ name: 'Support Agent', accessLevel: 'Executive', isDefault: false });
    expect(permOf(res.body.role, 'support')).toEqual({ read: true, write: true, update: false, delete: false });
    expect(permOf(res.body.role, 'leads')).toEqual({ read: false, write: false, update: false, delete: false });
  });

  it('TC-ROLE-004 role names are unique per workspace, case-insensitively (409)', async () => {
    const owner = await createOwner();
    await as(owner.token).post('/api/roles').send({ name: 'Closer' }).expect(201);
    expect((await as(owner.token).post('/api/roles').send({ name: 'CLOSER' })).status).toBe(409);
    const other = await createOwner();
    expect((await as(other.token).post('/api/roles').send({ name: 'Closer' })).status).toBe(201);
  });

  it('TC-ROLE-005 validates name and accessLevel', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/roles').send({})).status).toBe(400);
    const bad = await as(owner.token).post('/api/roles').send({ name: 'Godlike', accessLevel: 'God' });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe('accessLevel must be one of: Admin, Manager, Executive');
  });

  it('TC-ROLE-006 get by id; 404 for unknown / other workspace', async () => {
    const owner = await createOwner();
    const role = await createRole(owner.id, { name: 'Mine' });
    const other = await createOwner();
    expect((await as(owner.token).get(`/api/roles/${role._id}`)).body.role.name).toBe('Mine');
    expect((await as(owner.token).get(`/api/roles/${missingId()}`)).status).toBe(404);
    expect((await as(other.token).get(`/api/roles/${role._id}`)).status).toBe(404);
  });

  it('TC-ROLE-007 updating permissions propagates to role-based members only, and notifies them', async () => {
    const owner = await createOwner();
    const role = await createRole(owner.id, { permissions: { leads: READ_ONLY } });
    const follower = await createMember(owner, { role });
    const custom = await createMember(owner, { role });
    await TeamMember.updateOne({ _id: custom.id }, { accessType: 'custom' });

    const res = await as(owner.token).put(`/api/roles/${role._id}`).send({ permissions: [{ module: 'deals', permission: { read: true } }] });
    expect(res.status).toBe(200);

    const f = await TeamMember.findById(follower.id);
    expect(f!.permissions.find((p) => p.module === 'deals')!.permission.read).toBe(true);
    expect(f!.permissions.find((p) => p.module === 'leads')!.permission.read).toBe(false);
    const c = await TeamMember.findById(custom.id);
    expect(c!.permissions.find((p) => p.module === 'leads')!.permission.read).toBe(true);

    const notes = await as(follower.token).get('/api/notifications').expect(200);
    expect(JSON.stringify(notes.body)).toContain('Your permissions changed');
  });

  it('TC-ROLE-008 update validates accessLevel and returns 404 for unknown roles', async () => {
    const owner = await createOwner();
    const role = await createRole(owner.id);
    expect((await as(owner.token).put(`/api/roles/${role._id}`).send({ accessLevel: 'Boss' })).status).toBe(400);
    expect((await as(owner.token).put(`/api/roles/${missingId()}`).send({ name: 'Renamed' })).status).toBe(404);
    expect((await as(owner.token).put(`/api/roles/${role._id}`).send({ accessLevel: 'Manager' })).body.role.accessLevel).toBe('Manager');
  });

  it('TC-ROLE-009 renaming to an existing name → 409', async () => {
    const owner = await createOwner();
    await createRole(owner.id, { name: 'Alpha' });
    const beta = await createRole(owner.id, { name: 'Beta' });
    expect((await as(owner.token).put(`/api/roles/${beta._id}`).send({ name: 'alpha' })).status).toBe(409);
  });

  it('TC-ROLE-010 cannot delete a role that is still assigned (409); can after reassigning', async () => {
    const owner = await createOwner();
    const role = await createRole(owner.id);
    const m = await createMember(owner, { role });
    expect((await as(owner.token).delete(`/api/roles/${role._id}`)).status).toBe(409);
    await TeamMember.updateOne({ _id: m.id }, { isDeleted: true });
    expect((await as(owner.token).delete(`/api/roles/${role._id}`)).status).toBe(200);
    expect((await as(owner.token).get(`/api/roles/${role._id}`)).status).toBe(404);
  });

  it('TC-ROLE-011 a deleted role name can be reused', async () => {
    const owner = await createOwner();
    const role = await createRole(owner.id, { name: 'Temp' });
    await as(owner.token).delete(`/api/roles/${role._id}`).expect(200);
    expect((await as(owner.token).post('/api/roles').send({ name: 'Temp' })).status).toBe(201);
  });

  it('TC-ROLE-012 RBAC: team:read to list, team:write to create, owner-only delete', async () => {
    const owner = await createOwner();
    const reader = await createMember(owner, { permissions: { team: READ_ONLY } });
    const nobody = await createMember(owner, { permissions: {} });
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expect((await as(reader.token).get('/api/roles')).status).toBe(200);
    expect((await as(nobody.token).get('/api/roles')).status).toBe(403);
    expect((await as(reader.token).post('/api/roles').send({ name: 'Nope' })).status).toBe(403);
    expect((await as(admin.token).post('/api/roles').send({ name: 'Yes' })).status).toBe(201);
    const r = await createRole(owner.id);
    expect((await as(admin.token).delete(`/api/roles/${r._id}`)).status).toBe(403);
    expect((await api().get('/api/roles')).status).toBe(401);
  });
});
