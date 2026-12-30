/** Creating and editing leave types: what happens to balances. Models and services are mocked. */
jest.mock('../../../src/services/leaveAccrualService', () => ({ creditMonthlyLeave: jest.fn(), markCreditedUpTo: jest.fn() }));
jest.mock('../../../src/services/leaveBalanceService', () => ({ ensureBalancesForMember: jest.fn(), ensureBalancesForType: jest.fn() }));
jest.mock('../../../src/models/LeaveType', () => ({ __esModule: true, default: { create: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../../src/models/LeaveBalance', () => ({ __esModule: true, default: { updateMany: jest.fn() } }));

import LeaveType from '../../../src/models/LeaveType';
import LeaveBalance from '../../../src/models/LeaveBalance';
import { creditMonthlyLeave, markCreditedUpTo } from '../../../src/services/leaveAccrualService';
import { createLeaveType, updateLeaveType } from '../../../src/controllers/leave';

const M = (x: any) => x as jest.Mock;
const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const req = (body: any) => ({ body, params: { id: 't' }, userId: 'u', workspaceId: 'w' }) as any;
beforeEach(() => jest.clearAllMocks());

describe('creating a leave type', () => {
  it.each([
    [{ name: 'Casual Leave' }, 'monthly'], [{ name: 'Marriage' }, 'yearly'], [{ name: 'Flexi Leave' }, 'flexi'],
    [{ name: 'Casual Leave', creditMode: 'yearly' }, 'yearly'],
  ])('%j is saved as %s and credited straight away', async (body, mode) => {
    M(LeaveType.create).mockImplementation(async (d: any) => ({ _id: 't', ...d }));
    await createLeaveType(req({ daysPerYear: 12, ...body }), res());
    expect(M(LeaveType.create).mock.calls[0][0].creditMode).toBe(mode);
    expect(creditMonthlyLeave).toHaveBeenCalledWith({ workspaceId: 'w', typeId: 't' });
  });
  it('rejects an unknown way of giving it', async () => {
    const r = res();
    await createLeaveType(req({ name: 'X', daysPerYear: 1, creditMode: 'weekly' }), r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(LeaveType.create).not.toHaveBeenCalled();
  });
});

describe('editing a leave type', () => {
  async function edit(current: any, body: any) {
    const type = { _id: 't', name: 'Casual Leave', daysPerYear: 12, isSystemDefault: false, save: jest.fn(), ...current };
    M(LeaveType.findOne).mockResolvedValue(type);
    await updateLeaveType(req(body), res());
    return type;
  }
  const rewritten = () => M(LeaveBalance.updateMany).mock.calls.map((c) => c[1].$set.allocated);

  it('monthly: a new number only affects months still to come', async () => {
    const t = await edit({ creditMode: 'monthly' }, { daysPerYear: 24 });
    expect(t.daysPerYear).toBe(24);
    expect(rewritten()).toEqual([]);
    expect(markCreditedUpTo).not.toHaveBeenCalled();
  });
  it('all at once: a new number applies now', async () => {
    await edit({ creditMode: 'yearly' }, { daysPerYear: 20 });
    expect(rewritten()).toEqual([20]);
  });
  it('monthly → all at once tops up to the full number', async () => {
    await edit({ creditMode: 'monthly' }, { creditMode: 'yearly' });
    expect(rewritten()).toEqual([12]);
  });
  it('all at once → monthly keeps what people have and starts next month', async () => {
    await edit({ creditMode: 'yearly' }, { creditMode: 'monthly' });
    expect(rewritten()).toEqual([]);
    expect(markCreditedUpTo).toHaveBeenCalledTimes(1);
  });
  it('Earned Leave stays monthly and its number can change', async () => {
    const t = await edit({ name: 'Earned Leave', isSystemDefault: true }, { daysPerYear: 24, creditMode: 'yearly' });
    expect(t.creditMode).toBe('monthly');
    expect(t.daysPerYear).toBe(24);
    expect(rewritten()).toEqual([]);
  });
});
