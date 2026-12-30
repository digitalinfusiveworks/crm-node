/**
 * Auto-deducted leave that shouldn't stand: the real controllers, nightly job and services, run over a small
 * in-memory stand-in for the models (no database needed).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
const mockNotify = jest.fn();
let mockRequiredHours = 8;
let mockCron: () => Promise<void>;

jest.mock('../../src/models/LeaveRequest', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveRequest }));
jest.mock('../../src/models/LeaveBalance', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveBalance }));
jest.mock('../../src/models/LeaveType', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveType }));
jest.mock('../../src/models/EarnedLeaveDeduction', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.EarnedLeaveDeduction }));
jest.mock('../../src/models/TeamMember', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.TeamMember }));
jest.mock('../../src/models/Attendance', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.Attendance }));
jest.mock('../../src/models/User', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.User }));
jest.mock('../../src/services/notificationService', () => ({
  createActivityNotification: (p: any) => mockNotify(p),
  getWorkspaceAdminIds: async () => ['admin1'],
}));
jest.mock('../../src/services/wfhDay', () => ({ requiredHoursOnDay: async () => ({ requiredHours: mockRequiredHours }) }));
jest.mock('../../src/services/holidayService', () => ({ getHolidayOn: async () => null, getHolidayMap: async () => new Map() }));
jest.mock('../../src/controllers/shift', () => ({ resolveShift: async () => ({ workDays: [0, 1, 2, 3, 4, 5, 6] }) }));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: (_e: string, fn: any) => { mockCron = fn; } } }));

import { approveLeaveRequest, rejectLeaveRequest, getPendingRequests } from '../../src/controllers/leave';
import { startLeaveAutoDeductionJob } from '../../src/jobs/leaveAutoDeduction';
import { sendLeaveApprovalReminders } from '../../src/jobs/leaveApprovalReminders';
import { reverseDeductions, recheckAfterWfh, adjustUsed } from '../../src/services/autoDeductions';
import { leaveApproverIds } from '../../src/services/leaveApprovers';
import { startOfISTDay } from '../../src/utils/istDate';
import { db as mockDb } from '../helpers/memoryModels';

const day = (k: string) => startOfISTDay(new Date(k));
const DEC21 = day('2026-12-21');
const at = (iso: string) => jest.setSystemTime(new Date(iso));

const { LeaveRequest, LeaveBalance, LeaveType, EarnedLeaveDeduction, TeamMember, Attendance, User } = mockDb;
const used = (type = 'earned', year = 2026) => LeaveBalance.rows().find((b) => b.leaveTypeId === type && b.year === year)!.used;

const request = (over: any = {}) => LeaveRequest.add({
  _id: 'req', workspaceId: 'owner', requestedBy: 'emp', leaveTypeId: 'earned', isLWP: false, isHalfDay: false,
  startDate: DEC21, endDate: DEC21, totalDays: 1, status: 'pending', reviewerId: 'mgr', reviewerModel: 'TeamMember',
  createdAt: new Date('2026-12-20T05:00:00Z'), ...over,
});

async function call(handler: any, userId: string, accountType = 'member', id = 'req') {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await handler({ userId, accountType, workspaceId: 'owner', params: { id }, body: {}, query: {} }, res);
  return res;
}
const approve = (by = 'mgr', kind = 'member') => call(approveLeaveRequest, by, kind);
const nightJob = async (iso = '2026-12-22T00:10:00+05:30') => { at(iso); await mockCron(); };

beforeAll(() => { startLeaveAutoDeductionJob(); });
beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-20T10:00:00+05:30') });
  Object.values(mockDb).forEach((m) => m.reset());
  mockNotify.mockReset();
  mockRequiredHours = 8;
  User.add({ _id: 'owner', attendanceSettings: { dailyRequiredHours: 8, minimumPresentHours: 8, minimumHalfDayHours: 4 } });
  TeamMember.add({ _id: 'emp', invitedBy: 'owner', status: 'active' });
  TeamMember.add({ _id: 'admin1', invitedBy: 'x', status: 'active', role: { accessLevel: 'Admin' } });
  LeaveType.add({ _id: 'earned', workspaceId: 'owner', isSystemDefault: true, allowRollover: true });
  LeaveType.add({ _id: 'casual', workspaceId: 'owner', allowRollover: false });
  for (const t of ['earned', 'casual']) {
    LeaveBalance.add({ teamMemberId: 'emp', leaveTypeId: t, year: 2026, allocated: 6, carriedOver: 0, used: 0 });
  }
});
afterEach(() => jest.useRealTimers());

describe('leave approved after the day was already marked absent', () => {
  it('TC-LEAVE-LATE-001 @smoke one day of holiday costs one day, not two', async () => {
    request();
    await nightJob();
    expect(used()).toBe(1);
    at('2026-12-24T11:00:00+05:30');
    const res = await approve();
    expect(res.json.mock.calls[0][0]).toMatchObject({ returnedDays: 1 });
    expect(used()).toBe(1);
    expect(EarnedLeaveDeduction.rows()[0]).toMatchObject({ reversedReason: 'leave_approved' });
  });

  it('TC-LEAVE-LATE-002 a Casual Leave request gives the Earned Leave day back', async () => {
    request({ leaveTypeId: 'casual' });
    await nightJob();
    await approve();
    expect([used('earned'), used('casual')]).toEqual([0, 1]);
  });

  it('TC-LEAVE-LATE-003 Leave Without Pay costs no balance at all', async () => {
    request({ leaveTypeId: null, isLWP: true });
    await nightJob();
    await approve();
    expect([used('earned'), used('casual')]).toEqual([0, 0]);
  });

  it('TC-LEAVE-LATE-004 the last remaining day can still be approved', async () => {
    LeaveBalance.rows()[0].used = 5; // 1 left
    request();
    await nightJob();
    expect(used()).toBe(6);
    const res = await approve();
    expect(res.status).not.toHaveBeenCalled();
    expect(used()).toBe(6);
  });

  it('TC-LEAVE-LATE-005 approving twice charges once, and the job never charges the day again', async () => {
    request();
    await nightJob();
    await approve();
    expect((await approve()).status).toHaveBeenCalledWith(400);
    await nightJob();
    expect(used()).toBe(1);
  });

  it('TC-LEAVE-LATE-006 rejecting keeps the absence deduction', async () => {
    request();
    await nightJob();
    await call(rejectLeaveRequest, 'mgr');
    expect(used()).toBe(1);
  });

  it('TC-LEAVE-LATE-007 approved on time: the job deducts nothing', async () => {
    request();
    await approve();
    await nightJob();
    expect(used()).toBe(1);
    expect(EarnedLeaveDeduction.rows()).toHaveLength(0);
  });
});

describe('who can approve and who is told', () => {
  it('TC-LEAVE-WHO-001 @smoke manager, owner and admins are told; never the applicant', async () => {
    expect((await leaveApproverIds('owner', 'mgr', 'emp')).sort()).toEqual(['admin1', 'mgr', 'owner']);
    expect(await leaveApproverIds('owner', 'mgr', 'admin1')).not.toContain('admin1');
  });

  it('TC-LEAVE-WHO-002 an Admin sees and approves a request the manager forgot', async () => {
    request();
    const queue = await call(getPendingRequests, 'admin1');
    expect(queue.json.mock.calls[0][0].total).toBe(1);
    await approve('admin1');
    expect(LeaveRequest.rows()[0]).toMatchObject({ status: 'approved', reviewerId: 'admin1' });
  });

  it('TC-LEAVE-WHO-003 nobody approves their own leave, and an outsider is refused', async () => {
    request({ requestedBy: 'admin1' });
    expect((await approve('admin1')).status).toHaveBeenCalledWith(404);
    expect((await approve('stranger')).status).toHaveBeenCalledWith(404);
  });

  it('TC-LEAVE-WHO-004 a pending request is reminded once a day, by app only', async () => {
    request();
    const now = new Date('2026-12-22T09:30:00+05:30');
    expect(await sendLeaveApprovalReminders(now)).toBe(1);
    expect(await sendLeaveApprovalReminders(now)).toBe(0);
    expect(mockNotify.mock.calls[0][0]).toMatchObject({ event: 'reminder', emailCopy: false });
    expect(await sendLeaveApprovalReminders(new Date('2026-12-23T09:30:00+05:30'))).toBe(1);
  });

  it('TC-LEAVE-WHO-005 no reminder for a request made today or already decided', async () => {
    request({ createdAt: new Date('2026-12-22T03:00:00Z') });
    request({ _id: 'done', status: 'approved' });
    expect(await sendLeaveApprovalReminders(new Date('2026-12-22T09:30:00+05:30'))).toBe(0);
  });
});

describe('other reasons to give a deduction back', () => {
  it('TC-LEAVE-BACK-001 attendance correction or holiday: the whole day returns, once', async () => {
    await nightJob();
    expect(await reverseDeductions({ teamMemberId: 'emp', date: DEC21 }, 'correction_approved')).toBe(1);
    expect(await reverseDeductions({ workspaceId: 'owner', date: DEC21 }, 'holiday')).toBe(0);
    expect(used()).toBe(0);
  });

  it('TC-LEAVE-BACK-002 half-day WFH approved late returns only the extra part', async () => {
    Attendance.add({ teamMemberId: 'emp', date: DEC21, hoursWorked: 2 });
    await nightJob();
    expect(used()).toBe(0.75); // 6h short of 8
    mockRequiredHours = 4;
    await recheckAfterWfh('emp', 'owner', DEC21);
    expect(used()).toBe(0.25); // 2h short of 4
  });

  it('TC-LEAVE-BACK-003 after the New Year rollover the carried-over days are corrected too', async () => {
    LeaveBalance.add({ teamMemberId: 'emp', leaveTypeId: 'earned', year: 2027, allocated: 0, carriedOver: 5, used: 0 });
    LeaveBalance.rows()[0].used = 1;
    at('2027-01-05T10:00:00+05:30');
    await adjustUsed('emp', 'earned', 2026, -1);
    expect(used()).toBe(0);
    expect(LeaveBalance.rows().find((b) => b.year === 2027)!.carriedOver).toBe(6);
  });
});
