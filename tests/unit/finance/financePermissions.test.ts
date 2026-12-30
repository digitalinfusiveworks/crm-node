/**
 * Finance is permission based: every area has its own module key (config/financeModules.ts) and the guards
 * derive the action from the request. TeamMember is mocked, so this runs without a database.
 */
const findById = jest.fn();
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { findById: (...a: any[]) => findById(...a) } }));
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: jest.fn() } }));

import { requireAnyPermission, requireModuleByMethod } from '../../../src/middleware/auth';
import { FINANCE_MODULE_KEYS, FINANCE_MODULE_SEEDS } from '../../../src/config/financeModules';

function memberQuery(doc: any) {
  const q: any = { select: () => q, populate: () => q, lean: () => Promise.resolve(doc) };
  return q;
}
const perm = (module: string, ...actions: Array<'read' | 'write' | 'update' | 'delete'>) =>
  ({ module, permission: { read: false, write: false, update: false, delete: false, ...Object.fromEntries(actions.map(a => [a, true])) } });

function run(mw: any, req: any) {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return new Promise<{ res: any; nextCalled: boolean }>((resolve) => {
    Promise.resolve(mw({ accountType: 'member', userId: 'm1', ...req }, res, () => resolve({ res, nextCalled: true })))
      .then(() => setImmediate(() => resolve({ res, nextCalled: false })));
  });
}
const asMember = (permissions: any[], accessLevel = 'Member') =>
  findById.mockImplementation(() => memberQuery({ permissions, role: { accessLevel } }));

beforeEach(() => findById.mockReset());

describe('Finance module keys', () => {
  it('TC-UNIT-FIN-001 seeds one key per Finance area, with no duplicates', () => {
    expect(new Set(FINANCE_MODULE_KEYS).size).toBe(FINANCE_MODULE_KEYS.length);
    expect(FINANCE_MODULE_KEYS).toEqual(expect.arrayContaining([
      'quotations', 'invoices', 'financePayments', 'financeRefunds', 'expenseAll', 'expenseApprovals',
      'expenseSetup', 'banking', 'financeTax', 'financeReports', 'financeSettings',
    ]));
    expect(FINANCE_MODULE_SEEDS.every(m => m.label && m.description)).toBe(true);
  });
});

describe('requireAnyPermission', () => {
  const guard = requireAnyPermission(['expenseAll', 'read'], ['expenseApprovals', 'read']);

  it('TC-UNIT-FIN-002 lets the owner through without looking at permissions', async () => {
    expect((await run(guard, { accountType: 'owner' })).nextCalled).toBe(true);
    expect(findById).not.toHaveBeenCalled();
  });
  it('TC-UNIT-FIN-003 lets an Admin-access role through', async () => {
    asMember([], 'Admin');
    expect((await run(guard, {})).nextCalled).toBe(true);
  });
  it('TC-UNIT-FIN-004 passes when ANY listed permission is granted', async () => {
    asMember([perm('expenseApprovals', 'read')]);
    expect((await run(guard, {})).nextCalled).toBe(true);
  });
  it('TC-UNIT-FIN-005 matches module keys regardless of letter case (server stores them lowercase)', async () => {
    asMember([perm('expenseapprovals', 'read')]);
    expect((await run(guard, {})).nextCalled).toBe(true);
  });
  it('TC-UNIT-FIN-006 refuses with 403 when none is granted, or the wrong action is', async () => {
    asMember([perm('expenseAll', 'write'), perm('invoices', 'read')]);
    const { res, nextCalled } = await run(guard, {});
    expect(nextCalled).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('requireModuleByMethod', () => {
  const guard = requireModuleByMethod('banking', [
    [/\/rows\/[^/]+\/decision$/, 'update'],
    [/\/withdraw$/, 'delete'],
  ]);
  const call = (method: string, path: string) => run(guard, { method, path });

  it('TC-UNIT-FIN-007 maps GET→read, POST→write, PATCH/PUT→update, DELETE→delete', async () => {
    asMember([perm('banking', 'read')]);
    expect((await call('GET', '/accounts')).nextCalled).toBe(true);
    expect((await call('POST', '/accounts')).res.status).toHaveBeenCalledWith(403);
    asMember([perm('banking', 'write')]);
    expect((await call('POST', '/accounts')).nextCalled).toBe(true);
    asMember([perm('banking', 'update')]);
    expect((await call('PATCH', '/accounts/1')).nextCalled).toBe(true);
    expect((await call('PUT', '/accounts/1')).nextCalled).toBe(true);
    asMember([perm('banking', 'delete')]);
    expect((await call('DELETE', '/accounts/1')).nextCalled).toBe(true);
  });
  it('TC-UNIT-FIN-008 honours path overrides (a POST that only decides needs Update, a withdraw needs Delete)', async () => {
    asMember([perm('banking', 'write')]);
    expect((await call('POST', '/periods/1/rows/2/decision')).res.status).toHaveBeenCalledWith(403);
    expect((await call('POST', '/statements/1/withdraw')).res.status).toHaveBeenCalledWith(403);
    asMember([perm('banking', 'update')]);
    expect((await call('POST', '/periods/1/rows/2/decision')).nextCalled).toBe(true);
    asMember([perm('banking', 'delete')]);
    expect((await call('POST', '/statements/1/withdraw')).nextCalled).toBe(true);
  });
  it('TC-UNIT-FIN-009 a different module never satisfies the guard', async () => {
    asMember([perm('invoices', 'read', 'write', 'update', 'delete')]);
    expect((await call('GET', '/accounts')).res.status).toHaveBeenCalledWith(403);
  });
});
