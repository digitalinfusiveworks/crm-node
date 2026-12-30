/**
 * Platform administration — super admin auth, workspace directory, module
 * catalogue, and account managers.
 */
import Module from '../../src/models/Module';
import User from '../../src/models/User';
import AccountManager from '../../src/models/AccountManager';
import { api, as } from '../helpers/api';
import { createOwner, createMember, createSuperAdmin, missingId } from '../helpers/factories';
import { DEFAULT_PASSWORD } from '../helpers/data';
import { putFakeObject } from '../mocks/s3Service';
import { seedSuperAdmin } from '../../src/config/superadmin';
import SuperAdmin from '../../src/models/SuperAdmin';

describe('Super admin auth (/api/superadmin)', () => {
  it('TC-SA-001 @smoke logs in (email case-insensitive) and reads own profile', async () => {
    const sa = await createSuperAdmin();
    const res = await api().post('/api/superadmin/login').send({ email: sa.email.toUpperCase(), password: DEFAULT_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.admin).toMatchObject({ id: sa.id, accountType: 'superadmin' });
    const me = await as(res.body.token).get('/api/superadmin/me');
    expect(me.body.admin.email).toBe(sa.email);
  });

  it('TC-SA-002 wrong password / inactive / missing fields', async () => {
    const sa = await createSuperAdmin();
    const off = await createSuperAdmin({ isActive: false });
    expect((await api().post('/api/superadmin/login').send({ email: sa.email, password: 'wrong-pass' })).status).toBe(401);
    expect((await api().post('/api/superadmin/login').send({ email: off.email, password: DEFAULT_PASSWORD })).status).toBe(401);
    expect((await api().post('/api/superadmin/login').send({ email: sa.email })).status).toBe(400);
  });

  it('TC-SA-003 an owner token is not accepted on super admin routes', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/superadmin/me')).status).toBe(403);
    expect((await as(owner.token).get('/api/superadmin/workspaces')).status).toBe(403);
  });

  it('TC-SA-004 seedSuperAdmin creates the env-configured admin only once', async () => {
    process.env.SUPERADMIN_EMAIL = 'seed@platform.test';
    process.env.SUPERADMIN_PASSWORD = 'SeedPass#123';
    try {
      await seedSuperAdmin();
      await seedSuperAdmin();
      expect(await SuperAdmin.countDocuments()).toBe(1);
      expect((await api().post('/api/superadmin/login').send({ email: 'seed@platform.test', password: 'SeedPass#123' })).status).toBe(200);
    } finally {
      delete process.env.SUPERADMIN_EMAIL;
      delete process.env.SUPERADMIN_PASSWORD;
    }
  });
});

describe('Super admin — workspaces', () => {
  it('TC-SA-010 lists workspaces with search, pagination and member counts', async () => {
    const sa = await createSuperAdmin();
    const acme = await createOwner({ company: { name: 'Acme Rockets' } });
    await createOwner({ company: { name: 'Other Co' } });
    await createMember(acme);
    const res = await as(sa.token).get('/api/superadmin/workspaces?search=rockets');
    expect(res.status).toBe(200);
    expect(res.body.workspaces).toHaveLength(1);
    expect(res.body.workspaces[0]).toMatchObject({ id: acme.id, teamMemberCount: 1 });
    expect((await as(sa.token).get('/api/superadmin/workspaces?limit=1')).body.pagination).toMatchObject({ total: 2, pages: 2, limit: 1 });
    expect((await as(sa.token).get('/api/superadmin/workspaces?search=(')).status).toBe(200); // regex-escaped
  });

  it('TC-SA-011 workspace detail excludes passwords and the pending OTP; 400 bad id; 404 unknown', async () => {
    const sa = await createSuperAdmin();
    const owner = await createOwner();
    await createMember(owner);
    const res = await as(sa.token).get(`/api/superadmin/workspaces/${owner.id}`);
    expect(res.body.members).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toMatch(/"password":|"tempPassword"|"otp":/);
    expect((await as(sa.token).get('/api/superadmin/workspaces/xyz')).status).toBe(400);
    expect((await as(sa.token).get(`/api/superadmin/workspaces/${missingId()}`)).status).toBe(404);
  });
});

describe('Modules catalogue (/api/modules)', () => {
  it('TC-MOD-001 lists the seeded active modules publicly', async () => {
    const res = await api().get('/api/modules');
    expect(res.status).toBe(200);
    expect(res.body.modules.map((m: any) => m.key)).toEqual(expect.arrayContaining(['leads', 'deals', 'clients', 'team', 'support']));
  });

  it('TC-MOD-002 super admin creates (409 on dup key), updates and soft-deletes a module', async () => {
    const sa = await createSuperAdmin();
    const created = await as(sa.token).post('/api/modules').send({ key: 'invoicing', label: 'Invoicing' });
    expect(created.status).toBe(201);
    expect((await as(sa.token).post('/api/modules').send({ key: 'invoicing', label: 'Again' })).status).toBe(409);
    expect((await as(sa.token).post('/api/modules').send({ key: 'x' })).status).toBe(400);
    const id = created.body.module._id;
    expect((await as(sa.token).put(`/api/modules/${id}`).send({ label: 'Billing+' })).body.module.label).toBe('Billing+');
    await as(sa.token).delete(`/api/modules/${id}`).expect(200);
    expect((await api().get('/api/modules')).body.modules.map((m: any) => m.key)).not.toContain('invoicing');
    expect((await Module.findById(id))!.isActive).toBe(false);
    expect((await as(sa.token).put(`/api/modules/${missingId()}`).send({ label: 'x' })).status).toBe(404);
  });

  it('TC-MOD-003 only super admins can manage modules', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/modules').send({ key: 'k', label: 'L' })).status).toBe(403);
    expect((await api().post('/api/modules').send({ key: 'k', label: 'L' })).status).toBe(401);
  });
});

describe('Account managers (/api/superadmin/account-managers)', () => {
  const amPayload = (o: Record<string, any> = {}) => ({ name: 'Priya Rao', description: 'Your dedicated success manager', email: 'PRIYA@KF.TEST', ...o });

  it('TC-AM-001 @smoke create → list with assigned count → update → delete', async () => {
    const sa = await createSuperAdmin();
    const created = await as(sa.token).post('/api/superadmin/account-managers').send(amPayload());
    expect(created.status).toBe(201);
    expect(created.body.accountManager).toMatchObject({ name: 'Priya Rao', email: 'priya@kf.test', designation: 'Account Manager', status: 'active', avatarUrl: null });
    const id = created.body.accountManager._id;

    const owner = await createOwner();
    const assign = await as(sa.token).put(`/api/superadmin/workspaces/${owner.id}/account-manager`).send({ accountManagerId: id });
    expect(assign.status).toBe(200);
    expect((await as(sa.token).get('/api/superadmin/account-managers')).body.accountManagers[0].assignedCount).toBe(1);
    expect(JSON.stringify((await as(owner.token).get('/api/notifications')).body)).toContain('Priya Rao is your Account Manager');
    expect((await as(owner.token).get('/api/auth/me')).body.user.accountManager).toMatchObject({ name: 'Priya Rao' });

    expect((await as(sa.token).delete(`/api/superadmin/account-managers/${id}`)).status).toBe(409); // still assigned
    await as(sa.token).put(`/api/superadmin/workspaces/${owner.id}/account-manager`).send({ accountManagerId: null }).expect(200);
    expect((await as(sa.token).put(`/api/superadmin/account-managers/${id}`).send({ status: 'inactive' })).body.accountManager.status).toBe('inactive');
    expect((await as(sa.token).delete(`/api/superadmin/account-managers/${id}`)).status).toBe(200);
  });

  it.each([
    [{ name: '' }, 'name is required'],
    [{ description: ' ' }, 'description is required — it is shown to the workspace when this manager is assigned'],
    [{ status: 'away' }, 'status must be "active" or "inactive"'],
  ])('TC-AM-002 validation %j', async (o, message) => {
    const sa = await createSuperAdmin();
    const res = await as(sa.token).post('/api/superadmin/account-managers').send(amPayload(o));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-AM-003 avatar upload URL + validated avatar key', async () => {
    const sa = await createSuperAdmin();
    const url = await as(sa.token).post('/api/superadmin/account-managers/avatar-upload-url').send({ fileName: 'me.png', mimeType: 'image/png', sizeBytes: 1000 });
    expect(url.status).toBe(201);
    expect(url.body.key).toMatch(/^keywordsfly\/platform\/avatar\//);
    expect((await as(sa.token).post('/api/superadmin/account-managers/avatar-upload-url').send({ fileName: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 1 })).status).toBe(400);
    expect((await as(sa.token).post('/api/superadmin/account-managers').send(amPayload({ avatarKey: url.body.key }))).status).toBe(400); // not uploaded yet
    putFakeObject(url.body.key, 1000, 'image/png');
    const ok = await as(sa.token).post('/api/superadmin/account-managers').send(amPayload({ avatarKey: url.body.key }));
    expect(ok.body.accountManager.avatarUrl).toContain(url.body.key);
  });

  it('TC-AM-004 assignment validation', async () => {
    const sa = await createSuperAdmin();
    const owner = await createOwner();
    expect((await as(sa.token).put('/api/superadmin/workspaces/bad/account-manager').send({ accountManagerId: missingId() })).status).toBe(400);
    expect((await as(sa.token).put(`/api/superadmin/workspaces/${missingId()}/account-manager`).send({ accountManagerId: missingId() })).status).toBe(404);
    expect((await as(sa.token).put(`/api/superadmin/workspaces/${owner.id}/account-manager`).send({ accountManagerId: 'bad' })).status).toBe(400);
    expect((await as(sa.token).put(`/api/superadmin/workspaces/${owner.id}/account-manager`).send({ accountManagerId: missingId() })).status).toBe(404);
    expect(await AccountManager.countDocuments()).toBe(0);
    expect((await User.findById(owner.id))!.accountManagerId).toBeNull();
  });
});
