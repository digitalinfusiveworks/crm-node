/** 1 January: monthly types restart at 0, the others in full, unused days carry over only where allowed. */
const mockSchedule = jest.fn();
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: (...a: any[]) => mockSchedule(...a) } }));
jest.mock('../../../src/models/LeaveType', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/LeaveBalance', () => ({ __esModule: true, default: { findOne: jest.fn(), findOneAndUpdate: jest.fn() } }));

import LeaveType from '../../../src/models/LeaveType';
import TeamMember from '../../../src/models/TeamMember';
import LeaveBalance from '../../../src/models/LeaveBalance';
import { startLeaveBalanceResetJob } from '../../../src/jobs/leaveBalanceReset';

const M = (x: any) => x as jest.Mock;

it('gives each type the right opening balance', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  M(LeaveType.find).mockResolvedValue([
    { _id: 'cl', name: 'Casual Leave', creditMode: 'monthly', daysPerYear: 12, allowRollover: false },
    { _id: 'el', name: 'Earned Leave', isSystemDefault: true, daysPerYear: 24, allowRollover: true },
    { _id: 'ml', name: 'Marriage', creditMode: 'yearly', daysPerYear: 7, allowRollover: false },
    { _id: 'fl', name: 'Flexi', creditMode: 'flexi', daysPerYear: 5, allowRollover: false },
  ]);
  M(TeamMember.find).mockReturnValue({ select: jest.fn().mockResolvedValue([{ _id: 'm1' }]) });
  M(LeaveBalance.findOne).mockResolvedValue({ allocated: 10, carriedOver: 0, used: 4 });

  startLeaveBalanceResetJob();
  await mockSchedule.mock.calls[0][1]();

  const set = M(LeaveBalance.findOneAndUpdate).mock.calls.map((c) => [c[0].leaveTypeId, c[1].$set.allocated, c[1].$set.carriedOver]);
  expect(set).toEqual([['cl', 0, 0], ['el', 0, 6], ['ml', 7, 0], ['fl', 5, 0]]);
});
