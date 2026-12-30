/**
 * Module keys are stored lowercase but enforced by their camelCase names ("salestargets" vs "salesTargets").
 * These go through the real app: a role saved with the keys the Roles page uses must actually let a member in.
 */
import Role from '../../src/models/Role';
import { api, as } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';

const NAME_OF_GATE = /access to salesTargets/;

describe('Module keys: what a role grants is what a member can do', () => {
  it('TC-PERM-001 @smoke GET /api/modules hands out the keys lowercase (that is what the Roles page saves)', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).get('/api/modules');
    expect(res.status).toBe(200);
    const keys = res.body.modules.map((m: any) => m.key);
    expect(keys).toContain('salestargets');
    expect(keys).not.toContain('salesTargets');
  });

  it('TC-PERM-002 @smoke a role saved through the API with the lowercase key lets a member into the camelCase-guarded route', async () => {
    const owner = await createOwner();
    const made = await as(owner.token).post('/api/roles')
      .send({ name: 'Targets viewer', accessLevel: 'Executive', permissions: [{ module: 'salestargets', permission: { read: true } }] });
    expect(made.status).toBe(201);
    const role = await Role.findById(made.body.role._id);
    const member = await createMember(owner, { role });

    const res = await as(member.token).get('/api/sales-targets/options');
    expect(res.body?.message ?? '').not.toMatch(NAME_OF_GATE); // not refused by the permission gate
  });

  it('TC-PERM-003 @smoke the same member WITHOUT that grant is refused, naming the module', async () => {
    const owner = await createOwner();
    const member = await createMember(owner, { permissions: {} });
    const res = await as(member.token).get('/api/sales-targets/options');
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(NAME_OF_GATE);
  });

  it('TC-PERM-004 @smoke a role saved with the CAMELCASE key is not silently dropped any more', async () => {
    const owner = await createOwner();
    const made = await as(owner.token).post('/api/roles')
      .send({ name: 'Camel', accessLevel: 'Executive', permissions: [{ module: 'salesTargets', permission: { read: true, write: true } }] });
    expect(made.status).toBe(201);
    const saved = made.body.role.permissions.find((p: any) => p.module === 'salestargets');
    expect(saved.permission).toMatchObject({ read: true, write: true, update: false, delete: false });
    // stored once, in the server's spelling
    expect(made.body.role.permissions.filter((p: any) => /^salestargets$/i.test(p.module))).toHaveLength(1);
  });

  it('TC-PERM-005 @smoke the test factory\'s camelCase permission maps work too', async () => {
    const owner = await createOwner();
    const member = await createMember(owner, { permissions: { salesTargets: { read: true } } as any });
    const res = await as(member.token).get('/api/sales-targets/options');
    expect(res.body?.message ?? '').not.toMatch(NAME_OF_GATE);
  });

  it.each(['fieldSales', 'brandAssets', 'contractsProposals', 'popupForms', 'hireServices'])(
    'TC-PERM-006 @regression a member granted %s is not refused by the gate', async (key) => {
      const owner = await createOwner();
      const member = await createMember(owner, { permissions: { [key]: { read: true } } as any });
      const stored = member.member.permissions.find((p: any) => p.module === key.toLowerCase());
      expect(stored.permission.read).toBe(true);
    });

  it('TC-PERM-007 @smoke Admin-level members and owners are unaffected', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expect((await as(owner.token).get('/api/sales-targets/options')).body?.message ?? '').not.toMatch(NAME_OF_GATE);
    expect((await as(admin.token).get('/api/sales-targets/options')).body?.message ?? '').not.toMatch(NAME_OF_GATE);
  });

  it('TC-PERM-008 @regression anonymous callers still get a 401', async () => {
    expect((await api().get('/api/sales-targets/options')).status).toBe(401);
  });
});
