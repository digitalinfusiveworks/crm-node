import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Attendance from '../models/Attendance';
import AttendanceCorrectionRequest from '../models/AttendanceCorrectionRequest';
import PayrollRun from '../models/PayrollRun';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import WFHRequest from '../models/WFHRequest';
import { resolveShift } from './shift';
import { createActivityNotification } from '../services/notificationService';
import { syncDeduction } from '../services/syncDeduction';
import { DEFAULT_ATTENDANCE_SETTINGS } from '../utils/attendanceStatus';
import { dayStatusFor } from '../utils/dayRules';
import { requiredHoursOnDay } from '../services/wfhDay';
import { returnLeaveForWorkedDay } from '../services/workedLeave';
import { withHoursLabel } from '../utils/formatHours';
import {
  dateOnlyFromKey, istDateKey, istDateTimeFromKey, istMinutesSinceMidnight, startOfISTDay, todayISTDate,
} from '../utils/istDate';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function isRealDate(key: unknown): key is string {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const d = dateOnlyFromKey(key);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === key;
}

// ─── Owner / Admin: set a person's check-in and check-out for one day ─────────
// PUT /api/attendance/admin/record   { memberId, date: "YYYY-MM-DD", checkIn: "HH:mm", checkOut?: "HH:mm", reason }
// Times are IST. Creates the record if the person had none (they forgot to check in).
export async function setAttendanceTimes(req: Request, res: Response): Promise<void> {
  const bad = (message: string, status = 400) => { res.status(status).json({ message }); };
  try {
    const { userId, accountType, workspaceId } = req as any;
    const { memberId, date: dateKey, checkIn, checkOut, reason } = req.body ?? {};
    const note = typeof reason === 'string' ? reason.trim() : '';

    if (typeof memberId !== 'string' || !mongoose.isValidObjectId(memberId)) return bad('Select a team member');
    if (!isRealDate(dateKey)) return bad('Enter a valid date');
    if (typeof checkIn !== 'string' || !TIME.test(checkIn)) return bad('Enter a check-in time');
    if (checkOut && (typeof checkOut !== 'string' || !TIME.test(checkOut))) return bad('Enter a valid check-out time');
    if (!note) return bad('Enter a reason for the change');

    const day = startOfISTDay(istDateTimeFromKey(dateKey, '12:00'));
    const today = todayISTDate();
    if (day > today) return bad('You cannot set attendance for a future date');
    if (!checkOut && day < today) return bad('Enter a check-out time for a past date');

    const inAt = istDateTimeFromKey(dateKey, checkIn);
    const outAt = checkOut ? istDateTimeFromKey(dateKey, checkOut) : undefined;
    if (outAt && outAt <= inAt) return bad('Check-out must be after check-in');
    if (inAt > new Date() || (outAt && outAt > new Date())) return bad('Times cannot be in the future');

    const isOwnerRecord = memberId === String(workspaceId); // the owner's own attendance
    if (memberId === String(userId) && accountType !== 'owner') return bad('You cannot edit your own attendance', 403);
    if (isOwnerRecord && accountType !== 'owner') return bad('Only the owner can edit this record', 403);

    if (!isOwnerRecord) {
      const member: any = await TeamMember.findOne({ _id: memberId, invitedBy: workspaceId }).select('joinDate');
      if (!member) return bad('Team member not found', 404);
      if (member.joinDate && day < startOfISTDay(new Date(member.joinDate))) return bad('That date is before they joined');
    }

    const shift: any = await resolveShift(memberId, workspaceId);
    let record: any = await Attendance.findOne({ teamMemberId: memberId, date: day });
    const from = { checkIn: record?.checkIn ?? null, checkOut: record?.checkOut ?? null };

    if (!record) {
      const wfh = await WFHRequest.findOne({ requestedBy: memberId, status: 'approved', startDate: { $lte: day }, endDate: { $gte: day } });
      record = new Attendance({
        teamMemberId: memberId, workspaceId, date: day, status: wfh ? 'wfh' : 'present',
        shiftSnapshot: { name: shift.name, startTime: shift.startTime, endTime: shift.endTime },
      });
    }

    const owner = await User.findById(workspaceId).select('attendanceSettings');
    const settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
    const hours = outAt ? Math.round(((outAt.getTime() - inAt.getTime()) / 3_600_000) * 100) / 100 : undefined;
    const [h, m] = String(record.shiftSnapshot?.startTime ?? shift.startTime).split(':').map(Number);

    record.checkIn          = inAt;
    record.checkOut         = outAt;
    record.hoursWorked      = hours;
    const { requiredHours } = await requiredHoursOnDay(memberId, day, settings);
    record.dayStatus        = outAt ? dayStatusFor(hours, settings, requiredHours) : undefined;
    record.isLate           = istMinutesSinceMidnight(inAt) > h * 60 + m + (shift.gracePeriodMinutes ?? 0);
    record.isAutoCheckout   = false;
    record.requiresReview   = false;
    // 'none', not 'approved': the deduction must follow the new times, not be waived.
    record.correctionStatus = 'none';
    record.edits.push({ by: userId, at: new Date(), reason: note, from, to: { checkIn: inAt, checkOut: outAt ?? null } });
    await record.save();

    // A waiting correction request is answered by this edit; approving it later must not undo it.
    await AttendanceCorrectionRequest.updateMany(
      { attendanceId: record._id, status: 'pending' },
      { $set: { status: 'rejected', reviewNote: 'Times were set directly by an admin', reviewedAt: new Date() } },
    );

    const deduction = isOwnerRecord
      ? { before: 0, after: 0 }
      : await syncDeduction(String(workspaceId), memberId, day, hours ?? 0);
    const leaveReturned = isOwnerRecord ? 0 : await returnLeaveForWorkedDay(String(workspaceId), memberId, day);

    const paid = await PayrollRun.findOne({
      workspaceId, period: dateKey.slice(0, 7), status: { $in: ['APPROVED', 'LOCKED', 'PUBLISHED'] },
    });
    const payrollWarning = paid ? 'Payroll for this month is already approved. Check the payslip by hand.' : null;

    res.json({ message: 'Attendance updated', attendance: withHoursLabel(record), deduction, leaveReturned, payrollWarning });

    if (memberId !== String(userId)) {
      const diff = deduction.after - deduction.before;
      try {
        await createActivityNotification({
          workspaceId: String(workspaceId),
          actorId: String(userId),
          baseRecipientIds: [memberId],
          module: 'attendanceCorrection',
          entityId: String(record._id),
          event: 'updated',
          title: 'Your attendance was updated',
          message: `Times for ${istDateKey(day)} were changed: ${note}${diff > 0 ? `. ${diff} day(s) of leave deducted` : diff < 0 ? `. ${-diff} day(s) of leave returned` : ''}`,
          link: '/dashboard/attendance',
          emailCopy: false,
        });
      } catch (notifyErr) {
        console.error('[attendance/edit] notification failed (the edit itself succeeded):', notifyErr);
      }
    }
  } catch (err: any) {
    console.error('[attendance/edit] failed:', err);
    if (!res.headersSent) res.status(500).json({ message: err.message });
  }
}
