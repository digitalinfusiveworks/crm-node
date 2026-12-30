/** Leave returned when someone works, half-day leave / half-day WFH / today / no check-out on the calendar. */
/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('../../src/models/LeaveRequest', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveRequest }));
jest.mock('../../src/models/LeaveBalance', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveBalance }));
jest.mock('../../src/models/LeaveType', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveType }));
jest.mock('../../src/models/Attendance', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.Attendance }));
jest.mock('../../src/models/User', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.User }));
const mockNotify = jest.fn();
jest.mock('../../src/services/notificationService', () => ({ createActivityNotification: (p: any) => mockNotify(p) }));
jest.mock('../../src/services/holidayService', () => ({ getHolidayOn: async () => null, getHolidayMap: async () => new Map() }));
jest.mock('../../src/controllers/shift', () => ({ resolveShift: async () => ({ workDays: [0, 1, 2, 3, 4, 5, 6] }) }));

import { returnLeaveForWorkedDay, netLeaveDays } from '../../src/services/workedLeave';
import { buildAttendanceDayBreakdown } from '../../src/controllers/attendance';
import { dayStatusFor, needsReview } from '../../src/utils/dayRules';
import { DEFAULT_ATTENDANCE_SETTINGS as SETTINGS } from '../../src/utils/attendanceStatus';
import { startOfISTDay } from '../../src/utils/istDate';
import { db } from '../helpers/memoryModels';

const day = (k: string) => startOfISTDay(new Date(`${k}T12:00:00+05:30`));
const DEC21 = day('2026-12-21');
const used = () => db.LeaveBalance.rows()[0].used;
const worked = (hoursWorked: number, over: any = {}) => db.Attendance.add({ teamMemberId: 'emp', date: DEC21, hoursWorked, ...over });
const leave = (over: any = {}) => db.LeaveRequest.add({
  requestedBy: 'emp', status: 'approved', leaveTypeId: 'earned', isHalfDay: false, startDate: DEC21, endDate: DEC21,
  totalDays: 1, workedDays: [], workedVersion: 0, ...over,
});
const giveBack = () => returnLeaveForWorkedDay('ws', 'emp', DEC21);

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-22T15:00:00+05:30') });
  Object.values(db).forEach((m) => m.reset());
  mockNotify.mockReset();
  db.User.add({ _id: 'ws', attendanceSettings: SETTINGS });
  db.LeaveBalance.add({ teamMemberId: 'emp', leaveTypeId: 'earned', year: 2026, allocated: 6, carriedOver: 0, used: 1 });
});
afterEach(() => jest.useRealTimers());

describe('worked while on approved leave', () => {
  it('TC-ATT-RULE-001 @smoke a full day returns the leave, once', async () => {
    const r = leave();
    worked(8);
    expect(await giveBack()).toBe(1);
    expect(await giveBack()).toBe(0);
    expect(used()).toBe(0);
    expect(netLeaveDays(r)).toBe(0);
  });

  it('TC-ATT-RULE-002 half a day returns half, and follows later changes to the hours', async () => {
    leave();
    const a = worked(4);
    await giveBack();
    expect(used()).toBe(0.5);
    a.hoursWorked = 0;
    expect(await giveBack()).toBe(-0.5);
    expect(used()).toBe(1);
  });

  it('TC-ATT-RULE-003 half-day leave returns only when a whole day was worked', async () => {
    db.LeaveBalance.rows()[0].used = 0.5;
    leave({ isHalfDay: true, totalDays: 0.5 });
    const a = worked(4);
    expect(await giveBack()).toBe(0);
    a.hoursWorked = 8;
    expect(await giveBack()).toBe(0.5);
    expect(used()).toBe(0);
  });

  it('TC-ATT-RULE-004 nothing is returned for guessed hours or for today', async () => {
    leave();
    worked(14, { isAutoCheckout: true, requiresReview: true });
    expect(await giveBack()).toBe(0);
    expect(await returnLeaveForWorkedDay('ws', 'emp', day('2026-12-22'))).toBe(0);
    expect(used()).toBe(1);
  });
});

describe('day rules on the calendar', () => {
  const build = (over: any = {}) => buildAttendanceDayBreakdown({
    from: DEC21, to: DEC21, workDays: [0, 1, 2, 3, 4, 5, 6], leaveDateKeys: new Set(), records: [],
    settings: SETTINGS, todayIST: day('2026-12-22'), ...over,
  });
  const rec = (hoursWorked: number, over: any = {}) => ({ date: DEC21, checkIn: DEC21, checkOut: DEC21, hoursWorked, isLate: false, ...over });

  it('TC-ATT-RULE-005 today is not absent or owed before it ends', () => {
    const r = build({ from: day('2026-12-22'), to: day('2026-12-22') });
    expect(r.days[0].status).toBe('upcoming');
    expect([r.summary.daysAbsent, r.requiredHours]).toEqual([0, 0]);
  });

  it('TC-ATT-RULE-006 half-day leave keeps half the day owed', () => {
    const r = build({ halfLeaveDateKeys: new Set(['2026-12-21']), records: [rec(4)] });
    expect(r.days[0]).toMatchObject({ status: 'present', halfDayLeave: true });
    expect(r.requiredHours).toBe(4);
    expect(r.summary.daysPresent).toBe(0.5);
  });

  it('TC-ATT-RULE-007 a completed half-day WFH is Present', () => {
    expect(dayStatusFor(4, SETTINGS, 4)).toBe('present');
    expect(dayStatusFor(4, SETTINGS)).toBe('half_day');
    const r = build({ requiredByDate: new Map([['2026-12-21', 4]]), records: [rec(4)] });
    expect([r.days[0].status, r.requiredHours]).toEqual(['present', 4]);
  });

  it('TC-ATT-RULE-008 a day with no check-out is neither present nor absent', () => {
    const r = build({ records: [rec(14, { isAutoCheckout: true, requiresReview: true })] });
    expect(r.days[0]).toMatchObject({ status: 'needs_review', checkOut: expect.anything(), hoursWorked: expect.any(Number) });
    expect([r.summary.daysPresent, r.summary.daysAbsent, r.requiredHours]).toEqual([0, 0, 0]);
    expect(needsReview({ isAutoCheckout: true, requiresReview: true, correctionStatus: 'approved' })).toBe(false);
  });
});
