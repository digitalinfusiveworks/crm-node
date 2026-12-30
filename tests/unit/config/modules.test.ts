/**
 * config/modules.ts — normalizePermissions, and the regression that started this: every module the app seeds
 * must be grantable AND enforceable. No database: Module's own schema casts the keys (which is what lowercases
 * them), and Module.find is stubbed to return what the database would hold after seeding.
 */
import Module from '../../../src/models/Module';
import { MODULE_SEEDS, normalizePermissions } from '../../../src/config/modules';
import { grants } from '../../../src/utils/permissionKey';

const FULL = { read: true, write: true, update: true, delete: true };
const stored = MODULE_SEEDS.map((s) => new Module({ ...s })); // what the DB holds: keys already lowercased by the schema

let realFind: any;
beforeAll(() => { realFind = (Module as any).find; (Module as any).find = () => ({ select: async () => stored }); });
afterAll(() => { (Module as any).find = realFind; });

describe('config/modules — keys as the database really stores them', () => {
  it('TC-UNIT-MOD-001 @smoke the schema lowercases keys: some seeds are stored in a different spelling', () => {
    const differing = stored.filter((m, i) => m.key !== MODULE_SEEDS[i].key);
    // the schema lowercases keys, so exactly the seeds written with capitals differ (count follows the seeds, not a magic number)
    const withCapitals = MODULE_SEEDS.filter((s) => s.key !== s.key.toLowerCase());
    expect(withCapitals.length).toBeGreaterThan(0);
    expect(differing).toHaveLength(withCapitals.length);
    expect(stored.find((m) => m.key === 'salestargets')).toBeTruthy();
    expect(stored.every((m) => m.key === m.key.toLowerCase())).toBe(true);
  });

  it('TC-UNIT-MOD-002 @smoke a role that grants EVERY module can be enforced for EVERY module, in the code\'s own spelling', async () => {
    // what the Roles page posts: the keys it got from GET /api/modules
    const saved = await normalizePermissions(stored.map((m) => ({ module: m.key, permission: FULL })));
    expect(saved).toHaveLength(MODULE_SEEDS.length);
    for (const seed of MODULE_SEEDS) {
      // …and what requirePermission('<seed.key>', …) / usePermission('<seed.key>') ask for
      expect({ module: seed.key, read: grants(saved, seed.key, 'read') }).toEqual({ module: seed.key, read: true });
      expect(grants(saved, seed.key, 'delete')).toBe(true);
    }
  });

  it('TC-UNIT-MOD-003 @smoke granting only Field Sales / Sales Targets gives exactly those', async () => {
    const saved = await normalizePermissions([{ module: 'fieldsales', permission: { read: true } }, { module: 'salestargets', permission: { read: true, write: true } }]);
    expect(grants(saved, 'fieldSales', 'read')).toBe(true);
    expect(grants(saved, 'salesTargets', 'write')).toBe(true);
    expect(grants(saved, 'salesTargets', 'delete')).toBe(false);
    expect(grants(saved, 'leads', 'read')).toBe(false);
    expect(grants(saved, 'brandAssets', 'read')).toBe(false);
  });
});

describe('config/modules — normalizePermissions accepts the keys in any case', () => {
  it('TC-UNIT-MOD-004 @smoke a client that sends camelCase keys is no longer silently dropped', async () => {
    const saved = await normalizePermissions([{ module: 'fieldSales', permission: { read: true } }, { module: 'brandAssets', permission: { read: true, write: true } }]);
    expect(saved.find((p) => p.module === 'fieldsales')!.permission.read).toBe(true);
    expect(saved.find((p) => p.module === 'brandassets')!.permission).toEqual({ read: true, write: true, update: false, delete: false });
  });

  it('TC-UNIT-MOD-005 @regression it stores the SERVER\'s key (lowercase), however the client spelled it', async () => {
    const saved = await normalizePermissions([{ module: 'SalesTargets', permission: FULL }]);
    expect(saved.map((p) => p.module).every((k) => k === k.toLowerCase())).toBe(true);
    expect(saved.find((p) => p.module === 'salestargets')!.permission.read).toBe(true);
    expect(saved.some((p) => p.module === 'SalesTargets')).toBe(false);
  });

  it('TC-UNIT-MOD-006 @regression every module is always present, and anything not mentioned is all-false', async () => {
    const saved = await normalizePermissions([]);
    expect(saved).toHaveLength(MODULE_SEEDS.length);
    expect(saved.every((p) => !p.permission.read && !p.permission.write && !p.permission.update && !p.permission.delete)).toBe(true);
  });

  it('TC-UNIT-MOD-007 @regression a key that is not a module changes nothing', async () => {
    const saved = await normalizePermissions([{ module: 'notAModule', permission: FULL }]);
    expect(saved).toHaveLength(MODULE_SEEDS.length);
    expect(saved.some((p) => p.permission.read)).toBe(false);
  });

  it('TC-UNIT-MOD-008 @regression a partial permission fills the gaps with false', async () => {
    const saved = await normalizePermissions([{ module: 'leads', permission: { read: true } }]);
    expect(saved.find((p) => p.module === 'leads')!.permission).toEqual({ read: true, write: false, update: false, delete: false });
  });
});
