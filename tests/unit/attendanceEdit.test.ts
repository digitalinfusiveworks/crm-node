/** Owner/Admin sets check-in and check-out: hours, late mark, day status and leave deduction must follow. */
/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('../../src/models/LeaveRequest', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveRequest }));
jest.mock('../../src/models/LeaveBalance', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveBalance }));
jest.mock('../../src/models/LeaveType', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.LeaveType }));
jest.mock('../../src/models/EarnedLeaveDeduction', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.EarnedLeaveDeduction }));
jest.mock('../../src/models/TeamMember', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.TeamMember }));
jest.mock('../../src/models/User', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.User }));
jest.mock('../../src/models/WFHRequest', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.WFHRequest }));
jest.mock('../../src/models/PayrollRun', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.PayrollRun }));
jest.mock('../../src/models/AttendanceCorrectionRequest', () => ({ __esModule: true, default: require('../helpers/memoryModels').db.AttendanceCorrectionRequest }));
// The real Attendance schema (so the saved fields are checked), stored in memory.
jest.mock('../../src/models/Attendance', () => {
  const Real = jest.requireActual('../../src/models/Attendance').default;
  const store = require('../helpers/memoryModels').db.Attendance;
  const wrap = (data: any) => {
    const doc = new Real(data);
    doc.save = async () => {
      await doc.validate();
      const plain = doc.toObject();
      const row = store.rows().find((r: any) => String(r._id) === String(plain._id));
      if (row) { for (const k of Object.keys(row)) delete row[k]; Object.assign(row, plain); } else store.add(plain);
      return doc;
    };
    return doc;
  };
  const Model: any = function (data: any) { return wrap(data); };
  Model.findOne = async (f: any) => { const found = await store.findOne(f); return found ? wrap({ ...found }) : null; };
  return { __esModule: true, default: Model };
});
const mockNotify = jest.fn();
jest.mock('../../src/services/notificationService', () => ({ createActivityNotification: (p: any) => mockNotify(p) }));
jest.mock('../../src/services/wfhDay', () => ({ requiredHoursOnDay: async () => ({ requiredHours: 8 }) }));
jest.mock('../../src/services/holidayService', () => ({ getHolidayOn: async () => null }));
jest.mock('../../src/controllers/shift', () => ({
  resolveShift: async () => ({ name: 'General', startTime: '09:30', endTime: '18:30', gracePeriodMinutes: 15, workDays: [0, 1, 2, 3, 4, 5, 6] }),
}));

import { setAttendanceTimes } from '../../src/controllers/attendanceEdit';
import { startOfISTDay } from '../../src/utils/istDate';
import { db } from '../helpers/memoryModels';

const WS = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const EMP = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const ADMIN = 'cccccccccccccccccccccccc';
const DEC21 = startOfISTDay(new Date('2026-12-21T12:00:00+05:30'));

const used = () => db.LeaveBalance.rows()[0].used;
const deduction = () => db.EarnedLeaveDeduction.rows()[0];

async function edit(body: any = {}, userId = ADMIN, accountType = 'member') {
  const res: any = { headersSent: false };
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockImplementation(() => { res.headersSent = true; return res; });
  await setAttendanceTimes({
    userId, accountType, workspaceId: WS,
    body: { memberId: EMP, date: '2026-12-21', checkIn: '09:30', checkOut: '18:30', reason: 'Forgot to punch', ...body },
  } as any, res);
  return res;
}
const out = (res: any) => res.json.mock.calls[0][0];

/** The night job marked 21 Dec absent and took one day. */
function markedAbsent() {
  db.EarnedLeaveDeduction.add({ workspaceId: WS, teamMemberId: EMP, leaveTypeId: 'earned', date: DEC21, reason: 'absent', amount: 1, reversedAt: null });
  db.LeaveBalance.rows()[0].used = 1;
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-22T15:00:00+05:30') });
  Object.values(db).forEach((m) => m.reset());
  mockNotify.mockReset();
  db.User.add({ _id: WS, attendanceSettings: { dailyRequiredHours: 8, minimumPresentHours: 8, minimumHalfDayHours: 4 } });
  db.TeamMember.add({ _id: EMP, invitedBy: WS, status: 'active' });
  db.LeaveType.add({ _id: 'earned', workspaceId: WS, isSystemDefault: true, allowRollover: true });
  db.LeaveBalance.add({ teamMemberId: EMP, leaveTypeId: 'earned', year: 2026, allocated: 6, carriedOver: 0, used: 0 });
});
afterEach(() => jest.useRealTimers());

describe('setting attendance times', () => {
  it('TC-ATT-EDIT-001 @smoke an absent day marked present returns the leave', async () => {
    markedAbsent();
    const res = await edit();
    expect(out(res).deduction).toEqual({ before: 1, after: 0 });
    expect(used()).toBe(0);
    expect(db.Attendance.rows()[0]).toMatchObject({ hoursWorked: 9, dayStatus: 'present', isLate: false, correctionStatus: 'none' });
    expect(db.Attendance.rows()[0].edits[0].reason).toBe('Forgot to punch');
  });

  it('TC-ATT-EDIT-002 a second change moves the balance to match the latest times', async () => {
    markedAbsent();
    await edit({ checkIn: '10:00', checkOut: '16:00' }); // 6h: a quarter day short
    expect(used()).toBe(0.25);
    expect(db.Attendance.rows()[0]).toMatchObject({ dayStatus: 'half_day', isLate: true });
    await edit();                                        // full day
    expect(used()).toBe(0);
    await edit({ checkOut: '13:30' });                   // 4h: half a day short
    expect(used()).toBe(0.5);
    expect(deduction()).toMatchObject({ amount: 0.5, reversedAt: null });
    expect(db.Attendance.rows()[0].edits).toHaveLength(3);
  });

  it('TC-ATT-EDIT-003 saving the same times twice moves nothing the second time', async () => {
    markedAbsent();
    await edit({ checkOut: '13:30' });
    await edit({ checkOut: '13:30' });
    expect(used()).toBe(0.5);
  });

  it('TC-ATT-EDIT-004 short hours on a day never deducted are deducted once', async () => {
    const res = await edit({ checkOut: '13:30' });
    expect(out(res).deduction).toEqual({ before: 0, after: 0.5 });
    expect(used()).toBe(0.5);
  });

  it('TC-ATT-EDIT-005 a day covered by approved leave is never deducted', async () => {
    db.LeaveRequest.add({ requestedBy: EMP, status: 'approved', startDate: DEC21, endDate: DEC21 });
    await edit({ checkOut: '11:30' });
    expect(used()).toBe(0);
  });

  it('TC-ATT-EDIT-006 today can be left open, and nothing is deducted before the day ends', async () => {
    const res = await edit({ date: '2026-12-22', checkIn: '09:00', checkOut: '' });
    expect(out(res).deduction).toEqual({ before: 0, after: 0 });
    expect(db.Attendance.rows()[0].checkOut).toBeUndefined();
    expect(used()).toBe(0);
  });

  it('TC-ATT-EDIT-007 a waiting correction request is closed, payroll is warned, the employee is told', async () => {
    const res1 = await edit();
    const id = db.Attendance.rows()[0]._id;
    db.AttendanceCorrectionRequest.add({ attendanceId: id, status: 'pending' });
    db.PayrollRun.add({ workspaceId: WS, period: '2026-12', status: 'LOCKED' });
    const res2 = await edit({ checkOut: '18:00' });
    expect(out(res1).payrollWarning).toBeNull();
    expect(out(res2).payrollWarning).toMatch(/payslip/);
    expect(db.AttendanceCorrectionRequest.rows()[0].status).toBe('rejected');
    expect(mockNotify.mock.calls[0][0]).toMatchObject({ baseRecipientIds: [EMP], emailCopy: false });
  });

  it('TC-ATT-EDIT-008 bad input and self-editing are refused', async () => {
    const cases: Array<[any, number]> = [
      [{ checkOut: '09:00' }, 400], [{ reason: '  ' }, 400], [{ date: '2026-12-25' }, 400],
      [{ checkOut: '' }, 400], [{ date: '2026-02-31' }, 400], [{ memberId: ADMIN }, 403], [{ memberId: WS }, 403],
      [{ memberId: 'dddddddddddddddddddddddd' }, 404],
    ];
    for (const [body, status] of cases) expect((await edit(body)).status).toHaveBeenCalledWith(status);
    expect(db.Attendance.rows()).toHaveLength(0);
  });
});
