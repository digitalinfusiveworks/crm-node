import Holiday from '../models/Holiday';
import { reverseDeductions } from './autoDeductions';
import LeaveRequest from '../models/LeaveRequest';
import LeaveBalance from '../models/LeaveBalance';
import LeaveType from '../models/LeaveType';
import { creditModeOf } from '../utils/leaveCredit';
import { istDateKey, istYearMonth, startOfISTDay, dateOnlyFromKey } from '../utils/istDate';
import { countWorkingDays } from '../utils/workingDays';
import { getWeeklyOffDaysForMemberIds } from './weeklyOff';
import { createActivityNotification } from './notificationService';

export interface HolidayInfo { name: string }

/** "YYYY-MM-DD" → the IST start-of-day instant stored in Holiday.date / Attendance.date. */
export function holidayDateFromKey(dateKey: string): Date {
  return startOfISTDay(dateOnlyFromKey(dateKey));
}

/** True only for a real calendar date written as YYYY-MM-DD (rejects 2026-02-31, "tomorrow", …). */
export function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * The workspace's holidays between two dates (inclusive), keyed by "YYYY-MM-DD".
 * The Map doubles as the `holidays` lookup that countWorkingDays() takes.
 */
export async function getHolidayMap(workspaceId: string | any, from: Date, to: Date): Promise<Map<string, HolidayInfo>> {
  const rows = await Holiday.find({
    workspaceId,
    isDeleted: { $ne: true },
    type: { $ne: 'flexi' }, // flexi days are working days unless someone takes them as leave
    date: { $gte: startOfISTDay(from), $lte: startOfISTDay(to) },
  }).select('dateKey name').lean();
  return new Map(rows.map((h: any) => [h.dateKey, { name: h.name }]));
}

/** Is `date` (any instant on that IST day) a holiday for this workspace? */
export async function getHolidayOn(workspaceId: string | any, date: Date): Promise<HolidayInfo | null> {
  const day = startOfISTDay(date);
  const map = await getHolidayMap(workspaceId, day, day);
  return map.get(istDateKey(day)) ?? null;
}

/** The flexi holiday on this IST day, if there is one. */
export async function getFlexiHoliday(workspaceId: string | any, date: Date): Promise<HolidayInfo | null> {
  const row: any = await Holiday.findOne({
    workspaceId, isDeleted: { $ne: true }, type: 'flexi', dateKey: istDateKey(startOfISTDay(date)),
  }).select('name');
  return row ? { name: row.name } : null;
}

/**
 * A flexi holiday was removed or moved: flexi leave booked on the old date (today or later) is
 * cancelled and, if it was approved, the day goes back to the person.
 */
export async function cancelFlexiLeave(params: {
  workspaceId: string; dateKey: string; holidayName: string; actorId?: string;
}): Promise<LeaveReconcileResult> {
  const { workspaceId, dateKey, holidayName, actorId } = params;
  const result: LeaveReconcileResult = { adjusted: 0, cancelled: 0, refundedDays: 0 };
  const day = holidayDateFromKey(dateKey);
  if (day < startOfISTDay(new Date())) return result;

  const types: any[] = await LeaveType.find({ workspaceId }).select('name isSystemDefault creditMode');
  const flexiIds = types.filter((t) => creditModeOf(t) === 'flexi').map((t) => t._id);
  if (!flexiIds.length) return result;

  const requests = await LeaveRequest.find({
    workspaceId, leaveTypeId: { $in: flexiIds }, status: { $in: ['pending', 'approved'] }, startDate: day,
  });
  for (const r of requests) {
    const refund = r.status === 'approved' ? Math.max(0, r.totalDays - (r.workedDays ?? []).reduce((n, w) => n + w.days, 0)) : 0;
    if (refund > 0) {
      const balance = await LeaveBalance.findOne({ teamMemberId: r.requestedBy, leaveTypeId: r.leaveTypeId, year: istYearMonth(r.startDate).year });
      if (balance) {
        balance.used = Math.max(0, balance.used - refund);
        await balance.save();
        result.refundedDays += refund;
      }
    }
    r.status = 'cancelled';
    r.reviewNote = `${r.reviewNote ? `${r.reviewNote} — ` : ''}Cancelled automatically: ${holidayName} is no longer a flexi holiday on ${dateKey}.`;
    await r.save();
    result.cancelled += 1;
    try {
      await createActivityNotification({
        workspaceId, actorId, baseRecipientIds: [String(r.requestedBy)],
        module: 'leaveRequest', entityId: String(r._id), event: 'holiday_adjusted',
        title: 'Flexi leave cancelled',
        message: `${holidayName} is no longer a flexi holiday on ${dateKey}, so your flexi leave was cancelled${refund ? ' and the day returned to your balance' : ''}.`,
        link: `/dashboard/leave?openId=${r._id}`,
      });
    } catch (err) {
      console.error('[holidays/flexi] notification failed (leave already cancelled):', err);
    }
  }
  return result;
}

export interface LeaveReconcileResult { adjusted: number; cancelled: number; refundedDays: number }

/**
 * A holiday was added / removed — bring existing leave requests in line so no
 * one's leave is wasted on a day that is (now) a holiday.
 *
 *   'added'   pending + approved requests spanning the date are re-counted. The
 *             holiday day drops out of totalDays; for an approved, paid request
 *             the difference is handed back to the balance (balance.used goes
 *             down). A request that was only that day is cancelled, and fully
 *             refunded if it had been approved.
 *   'removed' only PENDING requests are re-counted (their days go back up;
 *             nothing is charged until approval, which still checks the
 *             balance). Approved leave is never re-charged retroactively.
 *
 * Call AFTER the holiday row has been written/soft-deleted, so the recount
 * sees the new state. Each request is recounted by its OWNER's shift, so a day that is
 * a weekly off for them (never counted) changes nothing, while the same date is a real
 * working day — and a holiday that saves leave — for someone on a longer week.
 */
export async function reconcileLeaveForHoliday(params: {
  workspaceId: string;
  dateKey: string;
  holidayName: string;
  mode: 'added' | 'removed';
  actorId?: string;
}): Promise<LeaveReconcileResult> {
  const { workspaceId, dateKey, holidayName, mode, actorId } = params;
  const result: LeaveReconcileResult = { adjusted: 0, cancelled: 0, refundedDays: 0 };

  const day = holidayDateFromKey(dateKey);

  // Declared after the night job ran: nobody was really absent that day.
  if (mode === 'added') await reverseDeductions({ workspaceId, date: day }, 'holiday');

  const requests = await LeaveRequest.find({
    workspaceId,
    status: { $in: mode === 'added' ? ['pending', 'approved'] : ['pending'] },
    startDate: { $lte: day },
    endDate: { $gte: day },
  });

  const { defaultOff, byMember: offByMember } = await getWeeklyOffDaysForMemberIds(
    String(workspaceId), requests.map((r) => r.requestedBy),
  );

  for (const r of requests) {
    const weeklyOffDays = offByMember.get(String(r.requestedBy)) ?? defaultOff;
    const holidays = await getHolidayMap(workspaceId, r.startDate, r.endDate);
    const oldDays = r.totalDays;
    const newDays = r.isHalfDay
      ? (holidays.has(istDateKey(r.startDate)) ? 0 : 0.5)
      : countWorkingDays(r.startDate, r.endDate, weeklyOffDays, holidays);
    if (newDays === oldDays) continue;

    const wasApproved = r.status === 'approved';
    // If they had worked on this date, that part was already returned — don't return it twice.
    const worked = mode === 'added' ? (r.workedDays ?? []).find((w) => w.date === dateKey) : undefined;
    if (worked) r.workedDays = (r.workedDays ?? []).filter((w) => w.date !== dateKey);
    const refund = wasApproved && !r.isLWP && r.leaveTypeId && newDays < oldDays
      ? Math.max(0, oldDays - newDays - (worked?.days ?? 0)) : 0;

    if (refund > 0) {
      const balance = await LeaveBalance.findOne({
        teamMemberId: r.requestedBy,
        leaveTypeId: r.leaveTypeId,
        year: istYearMonth(r.startDate).year,
      });
      if (balance) {
        balance.used = Math.max(0, balance.used - refund);
        await balance.save();
        result.refundedDays += refund;
      }
    }

    if (newDays === 0) {
      r.status = 'cancelled';
      r.reviewNote = `${r.reviewNote ? `${r.reviewNote} — ` : ''}Cancelled automatically: ${holidayName} is a holiday.`;
      result.cancelled += 1;
    } else {
      r.totalDays = newDays;
      result.adjusted += 1;
    }
    await r.save();

    try {
      const verb = mode === 'added' ? `${holidayName} was declared a holiday` : `${holidayName} is no longer a holiday`;
      await createActivityNotification({
        workspaceId: String(workspaceId),
        actorId,
        baseRecipientIds: [String(r.requestedBy)],
        module: 'leaveRequest',
        entityId: String(r._id),
        event: 'holiday_adjusted',
        title: 'Leave updated for a holiday',
        message: newDays === 0
          ? `${verb}, so your leave on ${dateKey} was cancelled${refund ? ' and the days returned to your balance' : ''}.`
          : `${verb} — your leave is now ${newDays} day(s) instead of ${oldDays}${refund ? `; ${refund} day(s) returned to your balance` : ''}.`,
        link: `/dashboard/leave?openId=${r._id}`,
      });
    } catch (err) {
      console.error('[holidays/reconcile] notification failed (leave already adjusted):', err);
    }
  }

  return result;
}
