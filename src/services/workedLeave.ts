/**
 * Someone on approved leave who came in and worked gets that leave back: a full day for a full day's hours,
 * half for half. The request keeps a `workedDays` list, so it is never returned twice and follows later
 * changes to the times (more hours returns more, fewer hours charges it again).
 */
import Attendance from '../models/Attendance';
import LeaveRequest from '../models/LeaveRequest';
import User from '../models/User';
import { resolveShift } from '../controllers/shift';
import { DEFAULT_ATTENDANCE_SETTINGS } from '../utils/attendanceStatus';
import { needsReview } from '../utils/dayRules';
import { istDateKey, istWeekday, istYearMonth, todayISTDate } from '../utils/istDate';
import { adjustUsed } from './autoDeductions';
import { getHolidayOn } from './holidayService';
import { createActivityNotification } from './notificationService';

/** Leave days a request really costs: what was approved minus days the person worked anyway. */
export function netLeaveDays(request: { totalDays: number; workedDays?: Array<{ days: number }> | null }): number {
  return request.totalDays - (request.workedDays ?? []).reduce((n, w) => n + w.days, 0);
}

/** Matches the leave to this day's attendance. Past days only. Returns the change in days returned. */
export async function returnLeaveForWorkedDay(workspaceId: string, teamMemberId: string, date: Date): Promise<number> {
  if (date >= todayISTDate()) return 0; // today isn't finished; the night job handles it
  const request: any = await LeaveRequest.findOne({
    requestedBy: teamMemberId, status: 'approved', startDate: { $lte: date }, endDate: { $gte: date },
  });
  if (!request) return 0;

  const attendance: any = await Attendance.findOne({ teamMemberId, date });
  if (attendance && needsReview(attendance)) return 0; // guessed hours — wait for the real ones

  // A weekly off or holiday inside a leave costs nothing, so there is nothing to return.
  const shift: any = await resolveShift(teamMemberId, workspaceId);
  if (!(shift.workDays ?? [1, 2, 3, 4, 5]).includes(istWeekday(date)) || await getHolidayOn(workspaceId, date)) return 0;

  const owner = await User.findById(workspaceId).select('attendanceSettings');
  const settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
  const hours = attendance?.hoursWorked ?? 0;
  const full = hours >= settings.minimumPresentHours;
  // On a half-day leave, working the other half is expected; only a whole day's work returns the leave half.
  const earned = request.isHalfDay ? (full ? 0.5 : 0) : full ? 1 : hours >= settings.minimumHalfDayHours ? 0.5 : 0;

  const key = istDateKey(date);
  const others = (request.workedDays ?? []).filter((w: any) => w.date !== key).map((w: any) => ({ date: w.date, days: w.days }));
  const before = (request.workedDays ?? []).find((w: any) => w.date === key)?.days ?? 0;
  const change = earned - before;
  if (!change) return 0;

  const version = request.workedVersion ?? 0;
  const claimed = await LeaveRequest.findOneAndUpdate(
    { _id: request._id, workedVersion: version ? version : { $in: [0, null] } },
    { $set: { workedDays: earned ? [...others, { date: key, days: earned }] : others, workedVersion: version + 1 } },
  );
  if (!claimed) return 0;

  if (!request.isLWP && request.leaveTypeId) {
    await adjustUsed(teamMemberId, request.leaveTypeId, istYearMonth(request.startDate).year, -change);
  }

  try {
    await createActivityNotification({
      workspaceId, actorId: workspaceId, baseRecipientIds: [String(teamMemberId)],
      module: 'leaveRequest', entityId: String(request._id), event: 'updated',
      title: change > 0 ? 'Leave returned: you worked that day' : 'Leave charged again',
      message: change > 0
        ? `${change} day(s) of leave for ${key} were returned because you worked that day`
        : `${-change} day(s) of leave for ${key} count again after your times were changed`,
      link: `/dashboard/leave?openId=${request._id}`,
      emailCopy: false,
    });
  } catch (err) {
    console.error('[workedLeave] notification failed (balance already updated):', err);
  }
  return change;
}
