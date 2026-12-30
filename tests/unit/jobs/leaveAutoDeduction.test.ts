/**
 * jobs/leaveAutoDeduction.ts — the nightly Earned Leave deduction, with half-day WFH.
 * Models are mocked and the cron callback is captured, so no database or scheduler is needed.
 */
let cronCallback: () => Promise<void>;
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: (_e: string, fn: () => Promise<void>) => { cronCallback = fn; } } }));
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/Attendance', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../../src/models/LeaveRequest', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../../src/models/LeaveType', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../../src/models/LeaveBalance', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../../src/models/EarnedLeaveDeduction', () => ({ __esModule: true, default: { findOne: jest.fn(), create: jest.fn() } }));
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../../src/controllers/shift', () => ({ resolveShift: jest.fn().mockResolvedValue({ workDays: [0, 1, 2, 3, 4, 5, 6] }) }));
jest.mock('../../../src/services/holidayService', () => ({ getHolidayOn: jest.fn().mockResolvedValue(null) }));
jest.mock('../../../src/services/wfhDay', () => ({ requiredHoursOnDay: jest.fn() }));

import TeamMember from '../../../src/models/TeamMember';
import Attendance from '../../../src/models/Attendance';
import LeaveRequest from '../../../src/models/LeaveRequest';
import LeaveType from '../../../src/models/LeaveType';
import LeaveBalance from '../../../src/models/LeaveBalance';
import EarnedLeaveDeduction from '../../../src/models/EarnedLeaveDeduction';
import User from '../../../src/models/User';
import { requiredHoursOnDay } from '../../../src/services/wfhDay';
import { startLeaveAutoDeductionJob } from '../../../src/jobs/leaveAutoDeduction';

const M = (x: any) => x as jest.Mock;
const SETTINGS = { dailyRequiredHours: 8, minimumPresentHours: 8, minimumHalfDayHours: 4 };

let balance: any;

/** Runs the job once for one member. `worked` = undefined → no attendance row at all. */
async function runJob({ worked, required }: { worked?: number; required: number }) {
  balance = { allocated: 10, carriedOver: 0, used: 0, save: jest.fn().mockResolvedValue(undefined) };
  M(TeamMember.find).mockResolvedValue([{ _id: 'm1', invitedBy: 'w1' }]);
  M(LeaveType.findOne).mockResolvedValue({ _id: 'earned' });
  M(User.findById).mockReturnValue({ select: jest.fn().mockResolvedValue({ attendanceSettings: SETTINGS }) });
  M(LeaveRequest.findOne).mockResolvedValue(null);
  M(Attendance.findOne).mockResolvedValue(worked === undefined ? null : { hoursWorked: worked, correctionStatus: 'none' });
  M(EarnedLeaveDeduction.findOne).mockResolvedValue(null);
  M(EarnedLeaveDeduction.create).mockResolvedValue({});
  M(LeaveBalance.findOne).mockResolvedValue(balance);
  M(requiredHoursOnDay).mockResolvedValue({ requiredHours: required, halfDayOnly: required < 8 });
  await cronCallback();
}
const deducted = () => balance.used;

beforeAll(() => { startLeaveAutoDeductionJob(); });
beforeEach(() => { jest.useFakeTimers({ now: new Date('2026-06-11T10:00:00+05:30') }); });
afterEach(() => { jest.useRealTimers(); });

describe('leaveAutoDeduction — ordinary days are unchanged', () => {
  it('TC-JOB-LEAVE-001 @smoke 6h of an 8h day costs 0.25 day', async () => {
    await runJob({ worked: 6, required: 8 });
    expect(deducted()).toBe(0.25);
  });

  it('TC-JOB-LEAVE-002 @smoke a complete day costs nothing', async () => {
    await runJob({ worked: 8, required: 8 });
    expect(deducted()).toBe(0);
    expect(EarnedLeaveDeduction.create).not.toHaveBeenCalled();
  });

  it('TC-JOB-LEAVE-003 @smoke no attendance and no WFH is a full-day absence (1.0)', async () => {
    await runJob({ worked: undefined, required: 8 });
    expect(deducted()).toBe(1);
    expect(M(EarnedLeaveDeduction.create).mock.calls[0][0]).toMatchObject({ reason: 'absent', amount: 1 });
  });
});

describe('leaveAutoDeduction — a single half-day WFH owes only half a day', () => {
  it('TC-JOB-LEAVE-004 @smoke completing the half (4h) costs nothing — it used to cost 0.5 day', async () => {
    await runJob({ worked: 4, required: 4 });
    expect(deducted()).toBe(0);
    expect(EarnedLeaveDeduction.create).not.toHaveBeenCalled();
  });

  it('TC-JOB-LEAVE-005 @smoke 2h of the 4h half costs 0.25 day (2h missing / 8h day)', async () => {
    await runJob({ worked: 2, required: 4 });
    expect(deducted()).toBe(0.25);
    expect(M(EarnedLeaveDeduction.create).mock.calls[0][0]).toMatchObject({ reason: 'short_hours', hoursWorked: 2, amount: 0.25 });
  });

  it('TC-JOB-LEAVE-006 @regression checked in but worked ~nothing costs the half that was owed (0.5)', async () => {
    await runJob({ worked: 0, required: 4 });
    expect(deducted()).toBe(0.5);
  });

  it('TC-JOB-LEAVE-007 @regression approved half-day WFH but never checked in costs 0.5, not a whole day', async () => {
    await runJob({ worked: undefined, required: 4 });
    expect(deducted()).toBe(0.5);
    expect(M(EarnedLeaveDeduction.create).mock.calls[0][0]).toMatchObject({ reason: 'absent', amount: 0.5 });
  });

  it('TC-JOB-LEAVE-008 @regression the lookup is made for the member, for YESTERDAY, with the workspace thresholds', async () => {
    await runJob({ worked: 2, required: 4 });
    const [member, day, thresholds] = M(requiredHoursOnDay).mock.calls[0];
    expect(member).toBe('m1');
    expect(day.toISOString()).toBe(new Date('2026-06-09T18:30:00.000Z').toISOString()); // 10 Jun 00:00 IST
    expect(thresholds).toMatchObject({ minimumPresentHours: 8, minimumHalfDayHours: 4 });
  });

  it('TC-JOB-LEAVE-009 @regression never takes more than the balance holds', async () => {
    await runJob({ worked: 0, required: 4 });
    balance.allocated = 0.25; balance.used = 0; balance.save.mockClear();
    M(LeaveBalance.findOne).mockResolvedValue(balance);
    M(EarnedLeaveDeduction.findOne).mockResolvedValue(null);
    await cronCallback();
    expect(balance.used).toBe(0.25); // capped at what was left, never negative
  });
});
