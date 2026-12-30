/** Monthly leave credit: the split of a yearly number into months, and who gets credited. Models are mocked. */
jest.mock('../../../src/models/LeaveType', () => ({ __esModule: true, default: { find: jest.fn(), updateOne: jest.fn() } }));
jest.mock('../../../src/models/LeaveBalance', () => ({ __esModule: true, default: { find: jest.fn(), updateMany: jest.fn(), bulkWrite: jest.fn() } }));
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { find: jest.fn() } }));

import LeaveType from '../../../src/models/LeaveType';
import LeaveBalance from '../../../src/models/LeaveBalance';
import TeamMember from '../../../src/models/TeamMember';
import { creditModeOf, nextMonthlyShare } from '../../../src/utils/leaveCredit';
import { backfillCreditModes, creditMonthlyLeave } from '../../../src/services/leaveAccrualService';

const M = (x: any) => x as jest.Mock;
const selecting = (rows: any[]) => ({ select: jest.fn().mockResolvedValue(rows) });
const MARCH = new Date('2027-03-01T06:00:00Z');

describe('leaveCredit rules', () => {
  it.each([24, 12, 10, 7, 5, 1])('12 months of %d days add up to exactly that', (days) => {
    let total = 0;
    for (let i = 0; i < 12; i++) total = Math.round((total + nextMonthlyShare(days, i)) * 100) / 100;
    expect(total).toBe(days);
  });
  it('24 a year is 2 a month, 12 is 1', () => {
    expect(nextMonthlyShare(24, 0)).toBe(2);
    expect(nextMonthlyShare(12, 5)).toBe(1);
  });
  it('recognises older types by name; the saved choice wins', () => {
    expect(creditModeOf({ name: 'Casual Leave' })).toBe('monthly');
    expect(creditModeOf({ name: 'Sick leave' })).toBe('monthly');
    expect(creditModeOf({ name: 'Flexi Leave' })).toBe('flexi');
    expect(creditModeOf({ name: 'Marriage Leave' })).toBe('yearly');
    expect(creditModeOf({ name: 'Casual Leave', creditMode: 'yearly' })).toBe('yearly');
    expect(creditModeOf({ name: 'Anything', isSystemDefault: true, creditMode: 'yearly' })).toBe('monthly');
  });
});

describe('creditMonthlyLeave', () => {
  beforeEach(() => jest.clearAllMocks());

  it('adds this month to monthly types only, once per balance', async () => {
    M(LeaveType.find).mockReturnValue(selecting([
      { _id: 'sick', workspaceId: 'w', name: 'Sick Leave', daysPerYear: 24, creditMode: 'monthly' },
      { _id: 'mat', workspaceId: 'w', name: 'Maternity', daysPerYear: 180, creditMode: 'yearly' },
    ]));
    M(TeamMember.find).mockReturnValue(selecting([{ _id: 'm1' }]));
    M(LeaveBalance.find)
      .mockReturnValueOnce(selecting([{ teamMemberId: 'm1', leaveTypeId: 'sick' }])) // already has a row
      .mockReturnValueOnce(selecting([{ _id: 'b1', leaveTypeId: 'sick', accrualMonthsCredited: [0, 1] }]));
    M(LeaveBalance.bulkWrite).mockResolvedValue({ modifiedCount: 1 });

    expect(await creditMonthlyLeave({}, MARCH)).toBe(1);
    const [op] = M(LeaveBalance.bulkWrite).mock.calls[0][0];
    expect(op.updateOne.filter).toEqual({ _id: 'b1', accrualMonthsCredited: { $ne: 2 } });
    expect(op.updateOne.update).toEqual({ $inc: { allocated: 2 }, $push: { accrualMonthsCredited: 2 } });
    expect(M(LeaveBalance.find).mock.calls[1][0].leaveTypeId).toEqual({ $in: ['sick'] });
  });

  it('one-time upgrade: a type already given in full keeps its balance and starts next month', async () => {
    M(LeaveType.find).mockReturnValue(selecting([{ _id: 'cl', name: 'Casual Leave' }, { _id: 'ml', name: 'Marriage' }]));
    await backfillCreditModes(MARCH);
    expect(M(LeaveBalance.updateMany)).toHaveBeenCalledTimes(1);
    expect(M(LeaveBalance.updateMany).mock.calls[0][1]).toEqual({ $set: { accrualMonthsCredited: [0, 1, 2] } });
    expect(M(LeaveType.updateOne).mock.calls.map((c) => c[1].$set.creditMode)).toEqual(['monthly', 'yearly']);
  });
});
