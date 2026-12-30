/** Admin → Global modules: switching for one workspace, and the history it leaves. */
const query = (value: any) => ({ select: () => query(value), sort: () => query(value), skip: () => query(value), limit: () => query(value), lean: () => Promise.resolve(value) });

jest.mock('../../../src/models/ModuleSwitchRule', () => ({ __esModule: true, default: { findOne: jest.fn(), updateOne: jest.fn(), find: jest.fn() } }));
jest.mock('../../../src/models/BillingAuditLog', () => ({ __esModule: true, default: { find: jest.fn(), countDocuments: jest.fn() } }));
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: jest.fn(), find: jest.fn() } }));
jest.mock('../../../src/models/AdminStaff', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/services/payments/billingSupport', () => ({
  ...jest.requireActual('../../../src/services/payments/billingSupport'), audit: jest.fn(),
}));
jest.mock('../../../src/services/payments/moduleSwitch', () => ({
  ...jest.requireActual('../../../src/services/payments/moduleSwitch'), storedOff: jest.fn().mockResolvedValue(['meetings']),
}));
jest.mock('../../../src/services/entitlementService', () => ({
  ...jest.requireActual('../../../src/services/entitlementService'),
  getPlans: jest.fn().mockResolvedValue(new Map([['starter', { code: 'starter', name: 'Starter' }]])),
  getEntitlements: jest.fn().mockResolvedValue({ tier: 'starter' }),
}));

import { saGetGlobalModules, saSetGlobalModules, saGlobalModuleHistory } from '../../../src/controllers/superadminBilling';

const Rule = require('../../../src/models/ModuleSwitchRule').default;
const Log = require('../../../src/models/BillingAuditLog').default;
const User = require('../../../src/models/User').default;
const AdminStaff = require('../../../src/models/AdminStaff').default;
const audit = require('../../../src/services/payments/billingSupport').audit as jest.Mock;

const WS = '507f1f77bcf86cd799439011';
const call = async (handler: any, req: any) => {
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
  await handler({ query: {}, body: {}, userId: WS, ...req }, res);
  return res;
};
const find = (body: any, key: string) => body.modules.flatMap((m: any) => [m, ...m.parts, ...m.parts.flatMap((p: any) => p.pages)]).find((n: any) => n.key === key);

describe('Global modules admin', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Rule.findOne.mockReturnValue(query(null));
    Rule.updateOne.mockResolvedValue({});
    User.findById.mockReturnValue(query({ name: 'Acme', email: 'a@acme.test' }));
  });

  it('TC-CTRL-GSW-001 saves a rule for one workspace and records who did it', async () => {
    const res = await call(saSetGlobalModules, { body: { keys: ['crm.forms.popup-forms'], enabled: false, scope: 'workspace', target: WS } });
    expect(res.statusCode).toBe(200);
    expect(Rule.updateOne).toHaveBeenCalledWith({ scope: 'workspace', target: WS }, { $set: { off: ['crm.forms.popup-forms'] } }, { upsert: true });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      actor: `superadmin:${WS}`, action: 'modules.switched', targetId: `workspace:${WS}`,
      after: expect.objectContaining({ label: 'Acme', names: ['CRM → Forms → Popup Forms'], enabled: false }),
    }));
  });

  it('TC-CTRL-GSW-002 shows what is locked because it is off for everyone', async () => {
    const res = await call(saGetGlobalModules, { query: { scope: 'plan', target: 'starter' } });
    expect(find(res.body, 'meetings')).toMatchObject({ enabled: false, locked: true });
    expect(find(res.body, 'crm.sales.field-sales')).toMatchObject({ enabled: true, locked: false });
    expect(res.body.plans).toEqual([{ code: 'starter', name: 'Starter' }]);
  });

  it('TC-CTRL-GSW-003 refuses an unknown plan, workspace or key and saves nothing', async () => {
    expect((await call(saSetGlobalModules, { body: { keys: ['crm'], enabled: false, scope: 'plan', target: 'nope' } })).statusCode).toBe(404);
    expect((await call(saSetGlobalModules, { body: { keys: ['crm'], enabled: false, scope: 'workspace', target: 'x' } })).statusCode).toBe(404);
    expect((await call(saSetGlobalModules, { body: { keys: ['crm.nothing'], enabled: false } })).statusCode).toBe(400);
    expect(Rule.updateOne).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('TC-CTRL-GSW-004 lists the history with the person’s name', async () => {
    Log.find.mockReturnValue(query([{ _id: '1', actor: `superadmin:${WS}`, createdAt: new Date('2026-01-01'), after: { enabled: false, names: ['CRM → Forms'], scope: 'global', label: 'Everyone' } }]));
    Log.countDocuments.mockResolvedValue(1);
    User.find.mockReturnValue(query([]));
    AdminStaff.find.mockReturnValue(query([{ _id: WS, name: 'Priya' }]));
    const res = await call(saGlobalModuleHistory, {});
    expect(res.body.entries).toEqual([expect.objectContaining({ by: 'Priya', changed: ['CRM → Forms'], enabled: false, label: 'Everyone' })]);
  });
});
