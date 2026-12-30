import mongoose from 'mongoose';
import WFHRequest from '../models/WFHRequest';
import Attendance from '../models/Attendance';
import { wfhRequiredHours } from '../utils/wfhRules';
import { todayISTDate } from '../utils/istDate';

/**
 * Hours a member owes on one date, taking their APPROVED WFH into account: a single half-day WFH
 * (morning or afternoon) only needs half a day's hours; everything else needs the full day.
 * Shared by checkout (what the member is told) and the nightly Earned Leave deduction job (what
 * is taken), so the two can never disagree.
 */
export async function requiredHoursOnDay(
  memberId: mongoose.Types.ObjectId | string,
  day: Date,
  thresholds: { minimumPresentHours: number; minimumHalfDayHours: number },
): Promise<{ requiredHours: number; halfDayOnly: boolean }> {
  const slots = await WFHRequest.find({
    requestedBy: memberId,
    status: 'approved',
    startDate: { $lte: day },
    endDate:   { $gte: day },
  }).select('isHalfDay halfDayPeriod').lean();
  return wfhRequiredHours(slots, thresholds);
}

/**
 * When a WFH request that covers TODAY becomes approved (a reviewer approves it, or an admin assigns it), anyone
 * who had ALREADY checked in as "present" is switched to WFH — the label check-in would have given them had the
 * request existed first. Nothing to do for days outside the range, or for someone who hasn't checked in yet
 * (check-in tags them as WFH itself). Returns how many attendance records were switched.
 */
export async function markTodayAsWfh(
  memberIds: Array<mongoose.Types.ObjectId | string>,
  startDate: Date,
  endDate: Date,
): Promise<number> {
  const today = todayISTDate();
  if (memberIds.length === 0 || startDate > today || endDate < today) return 0;
  const res = await Attendance.updateMany(
    { teamMemberId: { $in: memberIds }, date: today, status: 'present' }, // never touches a day that is already WFH
    { $set: { status: 'wfh' } },
  );
  return res?.modifiedCount ?? 0;
}

