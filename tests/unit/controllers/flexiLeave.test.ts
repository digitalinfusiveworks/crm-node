/** Flexi leave: one whole flexi holiday, within the yearly quota. Models are mocked. */
jest.mock('../../../src/services/weeklyOff', () => ({
  getWeeklyOffDaysForMemberIds: async () => ({ defaultOff: [0, 6], byMember: new Map() }),
}));
jest.mock('../../../src/services/holidayService', () => ({ getHolidayMap: jest.fn(), getHolidayOn: jest.fn(), getFlexiHoliday: jest.fn() }));
jest.mock('../../../src/services/notificationService', () => ({ createActivityNotification: jest.fn() }));
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { findById: jest.fn(), find: jest.fn() } }));
jest.mock('../../../src/models/LeaveRequest', () => ({ __esModule: true, default: { findOne: jest.fn(), create: jest.fn(), countDocuments: jest.fn() } }));
jest.mock('../../../src/models/LeaveBalance', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../../src/models/LeaveType', () => ({ __esModule: true, default: { findOne: jest.fn() } }));

import User from '../../../src/models/User';
import TeamMember from '../../../src/models/TeamMember';
import LeaveRequest from '../../../src/models/LeaveRequest';
import LeaveBalance from '../../../src/models/LeaveBalance';
import LeaveType from '../../../src/models/LeaveType';
import { getFlexiHoliday, getHolidayMap } from '../../../src/services/holidayService';
import { submitLeaveRequest } from '../../../src/controllers/leave';

const M = (x: any) => x as jest.Mock;
const id = (n: number) => String(n).padStart(24, '0');

async function apply(body: any, opts: { flexi?: boolean; used?: number; waiting?: number } = {}) {
  M(User.findById).mockReturnValue({ select: jest.fn().mockResolvedValue({ attendanceSettings: {} }) });
  M(getHolidayMap).mockResolvedValue(new Map());
  M(getFlexiHoliday).mockResolvedValue(opts.flexi === false ? null : { name: 'Lohri' });
  M(LeaveType.findOne).mockResolvedValue({ _id: id(7), name: 'Flexi Leave', creditMode: 'flexi' });
  M(LeaveRequest.findOne).mockResolvedValue(null);
  M(LeaveRequest.countDocuments).mockResolvedValue(opts.waiting ?? 0);
  M(LeaveBalance.findOne).mockResolvedValue({ allocated: 5, carriedOver: 0, used: opts.used ?? 0 });
  M(TeamMember.findById).mockResolvedValue({ reportingManager: id(50), reportingManagerModel: 'TeamMember' });
  M(LeaveRequest.create).mockClear();
  M(LeaveRequest.create).mockImplementation(async (d: any) => ({ _id: 'r', ...d, populate: async function () { return this; } }));
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await submitLeaveRequest({
    userId: id(1), workspaceId: id(100), accountType: 'member', params: {}, query: {},
    body: { leaveTypeId: id(7), reason: 'x', startDate: '2099-03-06', endDate: '2099-03-06', ...body },
  } as any, res);
  return { status: res.status.mock.calls[0]?.[0], message: res.json.mock.calls[0]?.[0]?.message };
}

describe('applying for flexi leave', () => {
  it('accepts one flexi holiday', async () => {
    expect((await apply({})).status).toBe(201);
  });
  it('refuses a date that is not a flexi holiday', async () => {
    const r = await apply({}, { flexi: false });
    expect(r.status).toBe(400);
    expect(r.message).toMatch(/not a flexi holiday/);
    expect(LeaveRequest.create).not.toHaveBeenCalled();
  });
  it('refuses a range or a half day', async () => {
    expect((await apply({ endDate: '2099-03-09' })).status).toBe(400);
    expect((await apply({ isHalfDay: true, halfDayPeriod: 'morning' })).status).toBe(400);
  });
  it('counts picks still waiting for approval against the quota', async () => {
    const r = await apply({}, { used: 3, waiting: 2 });
    expect(r.status).toBe(400);
    expect(r.message).toMatch(/Insufficient balance/);
  });
});
