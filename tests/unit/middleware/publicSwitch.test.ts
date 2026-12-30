/** Plan and workspace rules, and the "not available" answer on public links. */
jest.mock('../../../src/services/payments/moduleSwitch', () => ({ storedOff: jest.fn() }));
jest.mock('../../../src/models/ModuleSwitchRule', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/services/entitlementService', () => ({ getEntitlements: jest.fn() }));
jest.mock('../../../src/models/Form', () => ({ __esModule: true, default: { findById: jest.fn() } }));

import mongoose from 'mongoose';
import { websiteFormGate } from '../../../src/middleware/publicSwitch';
import { invalidateSwitchRules, offFor } from '../../../src/services/workspaceSwitch';

const storedOff = require('../../../src/services/payments/moduleSwitch').storedOff as jest.Mock;
const find = require('../../../src/models/ModuleSwitchRule').default.find as jest.Mock;
const getEntitlements = require('../../../src/services/entitlementService').getEntitlements as jest.Mock;
const findById = require('../../../src/models/Form').default.findById as jest.Mock;

const A = '507f1f77bcf86cd799439011';
const B = '507f1f77bcf86cd799439012';
const rules = (rows: any[]) => find.mockReturnValue({ lean: () => Promise.resolve(rows) });
const ownedBy = (workspaceId: string) => findById.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ workspaceId }) }) });

async function open(workspaceId: string) {
  ownedBy(workspaceId);
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await websiteFormGate({ params: { id: A } } as any, res, next);
  return { res, next };
}

describe('workspace and plan rules', () => {
  const state = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  beforeAll(() => Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 }));
  afterAll(() => {
    if (state) Object.defineProperty(mongoose.connection, 'readyState', state);
    else delete (mongoose.connection as any).readyState;
  });
  beforeEach(() => { jest.clearAllMocks(); invalidateSwitchRules(); storedOff.mockResolvedValue([]); rules([]); });

  it('TC-MW-PUBSW-001 with nothing switched off the form opens without any lookup', async () => {
    const { next } = await open(A);
    expect(next).toHaveBeenCalled();
    expect(findById).not.toHaveBeenCalled();
  });

  it('TC-MW-PUBSW-002 a workspace rule closes that customer’s form and nobody else’s', async () => {
    rules([{ scope: 'workspace', target: A, off: ['crm.forms'] }]);
    const closed = await open(A);
    expect(closed.res.status).toHaveBeenCalledWith(403);
    expect(closed.res.json.mock.calls[0][0].code).toBe('MODULE_DISABLED');
    expect(closed.next).not.toHaveBeenCalled();
    expect((await open(B)).next).toHaveBeenCalled();
  });

  it('TC-MW-PUBSW-003 a plan rule applies to the workspaces on that plan', async () => {
    rules([{ scope: 'plan', target: 'starter', off: ['crm.forms.website-forms'] }]);
    getEntitlements.mockImplementation(async (id: string) => ({ tier: id === A ? 'starter' : 'business' }));
    expect(await offFor(A)).toContain('crm.forms.website-forms');
    expect(await offFor(B)).toEqual([]);
  });

  it('TC-MW-PUBSW-004 platform-wide, plan and workspace lists add up', async () => {
    storedOff.mockResolvedValue(['meetings']);
    rules([{ scope: 'workspace', target: A, off: ['support'] }]);
    expect(await offFor(A)).toEqual(expect.arrayContaining(['meetings', 'support']));
  });
});
