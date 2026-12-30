/**
 * Makes a past day's Earned Leave deduction match its attendance as it stands now (used after an admin edits the
 * times). Charges more, gives some back, gives it all back, or does nothing. Today is left to the nightly job.
 */
import EarnedLeaveDeduction from '../models/EarnedLeaveDeduction';
import LeaveBalance from '../models/LeaveBalance';
import LeaveRequest from '../models/LeaveRequest';
import LeaveType from '../models/LeaveType';
import User from '../models/User';
import { resolveShift } from '../controllers/shift';
import { computeShortfallDeduction, DEFAULT_ATTENDANCE_SETTINGS } from '../utils/attendanceStatus';
import { istDateKey, istWeekday, istYearMonth, todayISTDate } from '../utils/istDate';
import { adjustUsed, applyDeduction } from './autoDeductions';
import { getHolidayOn } from './holidayService';
import { requiredHoursOnDay } from './wfhDay';

/** Days that should be deducted for this member and date, before looking at the balance. */
async function daysOwed(workspaceId: string, teamMemberId: string, date: Date, hoursWorked: number): Promise<number> {
  const onLeave = await LeaveRequest.findOne({
    requestedBy: teamMemberId, status: 'approved', startDate: { $lte: date }, endDate: { $gte: date },
  });
  if (onLeave || await getHolidayOn(workspaceId, date)) return 0;

  const shift: any = await resolveShift(teamMemberId, workspaceId);
  if (!(shift.workDays ?? [1, 2, 3, 4, 5]).includes(istWeekday(date))) return 0;

  const owner = await User.findById(workspaceId).select('attendanceSettings');
  const settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
  const { requiredHours } = await requiredHoursOnDay(teamMemberId, date, settings);
  return computeShortfallDeduction(hoursWorked, requiredHours, settings.minimumPresentHours);
}

/** Returns the days deducted for this date before and after. */
export async function syncDeduction(
  workspaceId: string, teamMemberId: string, date: Date, hoursWorked: number,
  why: 'admin_edit' | 'correction_approved' = 'admin_edit',
): Promise<{ before: number; after: number }> {
  const existing: any = await EarnedLeaveDeduction.findOne({ teamMemberId, date });
  const before: number = existing && !existing.reversedAt ? existing.amount : 0;
  if (date >= todayISTDate()) return { before, after: before };

  const owed = await daysOwed(workspaceId, teamMemberId, date, hoursWorked);
  const reason = hoursWorked === 0 ? 'absent' : 'short_hours';

  if (!existing) {
    const type: any = await LeaveType.findOne({ workspaceId, isSystemDefault: true });
    if (!type || owed <= 0) return { before: 0, after: 0 };
    await applyDeduction(workspaceId, teamMemberId, date, reason, owed, hoursWorked, String(type._id));
    const made: any = await EarnedLeaveDeduction.findOne({ teamMemberId, date, reversedAt: null });
    return { before: 0, after: made?.amount ?? 0 };
  }

  const year = istYearMonth(date).year;
  let after = owed;
  if (after > before) {
    const balance = await LeaveBalance.findOne({ teamMemberId, leaveTypeId: existing.leaveTypeId, year });
    const remaining = balance ? Math.max(0, balance.allocated + balance.carriedOver - balance.used) : 0;
    after = before + Math.min(after - before, remaining); // never goes negative
  }
  if (after === before) return { before, after };

  // Claim the record as it was read, so two edits at once can't both move the balance.
  const change = after === 0
    ? { reversedAt: new Date(), reversedReason: why } // keeps the old amount for audit
    : { amount: after, reversedAt: null, reason, hoursWorked };
  const claimed = await EarnedLeaveDeduction.findOneAndUpdate(
    { _id: existing._id, amount: existing.amount, reversedAt: existing.reversedAt ?? null },
    { $set: change, ...(after < before ? { $inc: { refundedAmount: before - after } } : {}) },
  );
  if (!claimed) throw new Error(`Deduction for ${istDateKey(date)} changed while saving — please save again`);

  await adjustUsed(teamMemberId, existing.leaveTypeId, year, after - before);
  return { before, after };
}
