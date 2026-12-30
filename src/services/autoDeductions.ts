/**
 * Earned Leave auto-deductions: charging them, and giving them back when it turns out they shouldn't stand
 * (leave approved late, attendance corrected, holiday declared, half-day WFH approved late).
 *
 * A given-back deduction is kept for audit with `reversedAt` set; everything that reads deductions
 * filters on `reversedAt: null`. Keeping the record also stops the nightly job from charging the day again.
 */
import Attendance from '../models/Attendance';
import EarnedLeaveDeduction, { DeductionReason, ReversalReason } from '../models/EarnedLeaveDeduction';
import LeaveBalance from '../models/LeaveBalance';
import LeaveRequest from '../models/LeaveRequest';
import LeaveType from '../models/LeaveType';
import User from '../models/User';
import { computeShortfallDeduction, DEFAULT_ATTENDANCE_SETTINGS } from '../utils/attendanceStatus';
import { istDateKey, istYearMonth } from '../utils/istDate';
import { requiredHoursOnDay } from './wfhDay';

/**
 * If `year` has already been rolled over, a later change to it (+delta days used) must also come off the next
 * year's carried-over figure, so nothing is lost or gained at New Year.
 */
async function carryToNextYear(teamMemberId: any, leaveTypeId: any, year: number, delta: number): Promise<void> {
  if (year >= istYearMonth(new Date()).year) return;
  const next = await LeaveBalance.findOne({ teamMemberId, leaveTypeId, year: year + 1 });
  if (!next) return;
  const type = await LeaveType.findById(leaveTypeId);
  if (!type?.allowRollover) return;
  next.carriedOver = Math.max(0, next.carriedOver - delta);
  await next.save();
}

/** Adds `delta` days to a balance's `used` (negative = give back). */
export async function adjustUsed(teamMemberId: any, leaveTypeId: any, year: number, delta: number): Promise<void> {
  if (!delta) return;
  await LeaveBalance.updateOne({ teamMemberId, leaveTypeId, year }, { $inc: { used: delta } });
  await carryToNextYear(teamMemberId, leaveTypeId, year, delta);
}

/** Gives back every live deduction matching `filter`. Safe to call twice. Returns the days returned. */
export async function reverseDeductions(filter: Record<string, any>, why: ReversalReason): Promise<number> {
  const live = await EarnedLeaveDeduction.find({ ...filter, reversedAt: null });
  let returned = 0;
  for (const d of live) {
    // Claim first, so two requests at once can't both give the same days back.
    const claimed = await EarnedLeaveDeduction.findOneAndUpdate(
      { _id: d._id, reversedAt: null },
      { $set: { reversedAt: new Date(), reversedReason: why } },
    );
    if (!claimed) continue;
    await adjustUsed(claimed.teamMemberId, claimed.leaveTypeId, istYearMonth(claimed.date).year, -claimed.amount);
    returned += claimed.amount;
  }
  return returned;
}

/** A half-day WFH approved after the night's deduction lowers the hours that were owed: return the difference. */
export async function recheckAfterWfh(teamMemberId: any, workspaceId: any, date: Date): Promise<void> {
  const d = await EarnedLeaveDeduction.findOne({ teamMemberId, date, reversedAt: null });
  if (!d) return;
  const owner = await User.findById(workspaceId).select('attendanceSettings');
  const settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
  const attendance = await Attendance.findOne({ teamMemberId, date });
  const { requiredHours } = await requiredHoursOnDay(teamMemberId as any, date, settings);
  const due = computeShortfallDeduction(attendance?.hoursWorked ?? 0, requiredHours, settings.minimumPresentHours);
  if (due >= d.amount) return;
  if (due <= 0) {
    await reverseDeductions({ _id: d._id }, 'wfh_approved');
    return;
  }
  const back = d.amount - due;
  const claimed = await EarnedLeaveDeduction.findOneAndUpdate(
    { _id: d._id, reversedAt: null, amount: d.amount },
    { $set: { amount: due }, $inc: { refundedAmount: back } },
  );
  if (claimed) await adjustUsed(teamMemberId, d.leaveTypeId, istYearMonth(date).year, -back);
}

/**
 * Charges one day's deduction, once per member per day, capped at the remaining balance.
 * The record is written before the balance, so two server instances can't both charge.
 */
export async function applyDeduction(
  workspaceId: string,
  teamMemberId: string,
  date: Date,
  reason: DeductionReason,
  computedAmount: number,
  hoursWorked: number | undefined,
  earnedLeaveTypeId: string,
): Promise<void> {
  if (computedAmount <= 0) return;
  if (await EarnedLeaveDeduction.findOne({ teamMemberId, date })) return;

  const year = istYearMonth(date).year;
  const balance = await LeaveBalance.findOne({ teamMemberId, leaveTypeId: earnedLeaveTypeId, year });
  if (!balance) return; // no Earned Leave balance record — nothing to deduct from

  const remaining = Math.max(0, balance.allocated + balance.carriedOver - balance.used);
  const amount = Math.min(computedAmount, remaining); // never goes negative

  try {
    await EarnedLeaveDeduction.create({
      workspaceId, teamMemberId, leaveTypeId: earnedLeaveTypeId, date, reason, hoursWorked, amount,
    });
  } catch (err: any) {
    if (err?.code !== 11000) console.error(`[autoDeductions] ${istDateKey(date)} ${teamMemberId}:`, err);
    return;
  }
  if (amount > 0) {
    balance.used += amount;
    await balance.save();
    await carryToNextYear(teamMemberId, earnedLeaveTypeId, year, amount);
  }

  // The leave may have been approved while this was running.
  const approved = await LeaveRequest.findOne({
    requestedBy: teamMemberId, status: 'approved', startDate: { $lte: date }, endDate: { $gte: date },
  });
  if (approved) await reverseDeductions({ teamMemberId, date }, 'leave_approved');
}
