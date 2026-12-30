import Attendance from '../models/Attendance';
import LeaveRequest from '../models/LeaveRequest';
import Shift from '../models/Shift';
import TeamMember from '../models/TeamMember';
import { getHolidayOn } from './holidayService';
import { getWeeklyOffDaysForMemberIds } from './weeklyOff';
import { addDaysToDateKey, istDateKey, istDateTimeFromKey, istWeekday, startOfISTDay } from '../utils/istDate';

/**
 * May a person's automatic task clock run right now?
 *
 * Someone who uses attendance (any record in the last 30 days) must be checked
 * in and not checked out. Everyone else (and the owner) is stopped on a holiday,
 * a weekly off or approved full-day leave. Full-day leave stops both.
 */

export const ATTENDANCE_LOOKBACK_DAYS = 30;

/** A shift that ends on the day after it starts. */
export const isNightShift = (s?: { startTime?: string; endTime?: string } | null): boolean =>
  !!s?.startTime && !!s?.endTime && s.endTime <= s.startTime;

export interface Availability {
  available: boolean;
  reason?: 'leave' | 'not_checked_in' | 'checked_out' | 'holiday' | 'weekly_off';
  /** For a night shift: when the current window closes. */
  windowEnd?: Date;
}

async function onFullDayLeave(memberId: any, now: Date): Promise<boolean> {
  const today = startOfISTDay(now);
  return !!(await LeaveRequest.exists({
    requestedBy: memberId,
    status: 'approved',
    isHalfDay: { $ne: true },
    startDate: { $lte: new Date(today.getTime() + 86400000 - 1) },
    endDate: { $gte: today },
  }));
}

export async function getAvailability(
  workspaceId: any,
  memberId: any,
  memberModel: string,
  now: Date = new Date(),
): Promise<Availability> {
  const isMember = memberModel === 'TeamMember';
  const today = startOfISTDay(now);

  if (isMember) {
    if (await onFullDayLeave(memberId, now)) return { available: false, reason: 'leave' };

    const since = new Date(today.getTime() - ATTENDANCE_LOOKBACK_DAYS * 86400000);
    if (await Attendance.exists({ teamMemberId: memberId, date: { $gte: since } })) {
      const yesterdayKey = addDaysToDateKey(istDateKey(now), -1);
      // A night shift that started yesterday is still open until its end time today,
      // even though the 23:59 job has already closed the attendance record.
      const prev: any = await Attendance.findOne({ teamMemberId: memberId, date: startOfISTDay(istDateTimeFromKey(yesterdayKey, '12:00')) }).lean();
      if (prev && isNightShift(prev.shiftSnapshot) && (!prev.checkOut || prev.isAutoCheckout)) {
        const end = istDateTimeFromKey(istDateKey(now), prev.shiftSnapshot.endTime);
        if (now < end) return { available: true, windowEnd: end };
      }
      const rec: any = await Attendance.findOne({ teamMemberId: memberId, date: today }).lean();
      if (!rec) return { available: false, reason: 'not_checked_in' };
      const night = isNightShift(rec.shiftSnapshot);
      if (rec.checkOut && !(night && rec.isAutoCheckout)) return { available: false, reason: 'checked_out' };
      return night
        ? { available: true, windowEnd: istDateTimeFromKey(addDaysToDateKey(istDateKey(now), 1), rec.shiftSnapshot.endTime) }
        : { available: true };
    }
  }

  if (await getHolidayOn(workspaceId, today)) return { available: false, reason: 'holiday' };

  // Weekly offs apply only where the workspace has actually set up shifts.
  const member: any = isMember ? await TeamMember.findById(memberId).select('shiftId').lean() : null;
  if (member?.shiftId || (await Shift.exists({ createdBy: workspaceId, isDeleted: false }))) {
    const { defaultOff, byMember } = isMember
      ? await getWeeklyOffDaysForMemberIds(String(workspaceId), [memberId])
      : await getWeeklyOffDaysForMemberIds(String(workspaceId), [String(workspaceId)]);
    const off = byMember.get(String(isMember ? memberId : workspaceId)) ?? defaultOff;
    if (off.includes(istWeekday(now))) return { available: false, reason: 'weekly_off' };
  }
  return { available: true };
}
