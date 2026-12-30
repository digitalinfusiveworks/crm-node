import { Request, Response } from 'express';
import Attendance from '../models/Attendance';
import AttendanceCorrectionRequest from '../models/AttendanceCorrectionRequest';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import { DEFAULT_ATTENDANCE_SETTINGS } from '../utils/attendanceStatus';
import { dayStatusFor, needsReview } from '../utils/dayRules';
import { requiredHoursOnDay } from '../services/wfhDay';
import { createActivityNotification } from '../services/notificationService';
import { withHoursLabel } from '../utils/formatHours';
import { grants } from '../utils/permissionKey';
import { syncDeduction } from '../services/syncDeduction';
import { returnLeaveForWorkedDay } from '../services/workedLeave';

// ─── Team member: Submit correction request ───────────────────────────────────
export async function submitCorrection(req: Request, res: Response): Promise<void> {
  try {
    const memberId    = (req as any).userId;
    const workspaceId = (req as any).workspaceId;
    const { attendanceId } = req.params;
    const { proposedCheckIn, proposedCheckOut, reason } = req.body;

    if ((!proposedCheckIn && !proposedCheckOut) || !reason) {
      res.status(400).json({ message: 'At least one of proposedCheckIn/proposedCheckOut, and reason, are required' });
      return;
    }

    const attendance = await Attendance.findOne({ _id: attendanceId, teamMemberId: memberId });
    if (!attendance) {
      res.status(404).json({ message: 'Attendance record not found' });
      return;
    }
    if (attendance.correctionStatus === 'pending') {
      res.status(409).json({ message: 'A correction request is already pending for this record' });
      return;
    }
    if (attendance.correctionStatus === 'approved') {
      res.status(409).json({ message: 'This record has already been approved' });
      return;
    }

    let checkIn: Date | undefined;
    let checkOut: Date | undefined;

    if (proposedCheckIn) {
      checkIn = new Date(proposedCheckIn);
      if (isNaN(checkIn.getTime())) { res.status(400).json({ message: 'Invalid proposedCheckIn date' }); return; }
    }
    if (proposedCheckOut) {
      checkOut = new Date(proposedCheckOut);
      if (isNaN(checkOut.getTime())) { res.status(400).json({ message: 'Invalid proposedCheckOut date' }); return; }
    }

    // The stored check-out is only the 11:59 PM placeholder, so a real one has to be given.
    if (needsReview(attendance) && !checkOut) {
      res.status(400).json({ message: 'No check-out was recorded for this day. Enter your actual check-out time.' });
      return;
    }

    // Validate ordering: use the proposed value if given, else fall back to the existing record's value
    const effectiveIn  = checkIn  ?? attendance.checkIn;
    const effectiveOut = checkOut ?? attendance.checkOut;
    if (effectiveOut && effectiveOut <= effectiveIn) {
      res.status(400).json({ message: 'Check-out must be after check-in' });
      return;
    }

    const member = await TeamMember.findById(memberId);
    if (!member) { res.status(404).json({ message: 'Team member not found' }); return; }

    let reviewerId    = member.reportingManager;
    let reviewerModel = member.reportingManagerModel;

    if (!reviewerId || !reviewerModel) {
      reviewerId    = workspaceId;
      reviewerModel = 'User';
    }

  const setFields: any = {
  requestedBy: memberId,
  workspaceId,
  reason,
  status: 'pending',
  reviewerId,
  reviewerModel,
};
const unsetFields: any = { reviewNote: '', reviewedAt: '' };

if (checkIn)  setFields.proposedCheckIn  = checkIn;  else unsetFields.proposedCheckIn  = '';
if (checkOut) setFields.proposedCheckOut = checkOut; else unsetFields.proposedCheckOut = '';

const correction = await AttendanceCorrectionRequest.findOneAndUpdate(
  { attendanceId },
  { $set: setFields, $unset: unsetFields },
  { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
);

    attendance.correctionStatus = 'pending';
    await attendance.save();

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String(memberId),
      baseRecipientIds: [String(reviewerId)],
      module: 'attendanceCorrection',
      entityId: String(correction._id),
      event: 'submitted',
      title: 'Attendance correction awaiting your approval',
      message: `A correction request needs your review: ${reason}`,
      link: `/dashboard/attendance?openId=${correction._id}`,
    });

    res.status(201).json({ message: 'Correction request submitted', correction });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Reviewer: List pending corrections assigned to me (or the full
// workspace queue for the owner / a team-access member, e.g. Admin
// accessLevel) — mirrors leave.ts's getPendingRequests exactly. ──────────────
export async function getPendingCorrections(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType, workspaceId } = req as any;

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const statusWindow = { $or: [{ status: 'pending' }, { status: { $in: ['approved', 'rejected'] }, reviewedAt: { $gte: thirtyDaysAgo } }] };

    let query: Record<string, unknown>;

    if (accountType === 'owner') {
      query = { workspaceId, ...statusWindow };
    } else {
      const member = await TeamMember.findById(userId).select('permissions');
      const hasTeamAccess = grants(member?.permissions, 'team', 'read');

      query = hasTeamAccess
        ? { workspaceId, ...statusWindow }
        : { reviewerId: userId, reviewerModel: 'TeamMember', ...statusWindow };
    }

    const corrections = await AttendanceCorrectionRequest.find(query as any)
      .populate('attendanceId')
      .populate({ path: 'requestedBy', select: 'name email role', populate: { path: 'role', select: 'name' } })
      .populate('reviewerId', 'name email')   
      .sort({ status: 1, createdAt: -1 });    

    const total = corrections.filter(c => c.status === 'pending').length; // keep "total" meaning pending count

    res.json({ total, corrections });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Reviewer: Approve correction ─────────────────────────────────────────────
export async function approveCorrection(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType } = req as any;
    const { correctionId } = req.params;
    const { reviewNote } = req.body;

    const correction = await AttendanceCorrectionRequest.findById(correctionId);
    if (!correction) { res.status(404).json({ message: 'Correction request not found' }); return; }

    // The owner can always act on any request in their own workspace.
    // Otherwise, only the assigned reviewer can act.
    const isOwnerOverride =
      accountType === 'owner' && correction.workspaceId.toString() === userId;

    const isAssignedReviewer =
      correction.reviewerId.toString() === userId &&
      correction.reviewerModel === (accountType === 'owner' ? 'User' : 'TeamMember');

    if (!isOwnerOverride && !isAssignedReviewer) {
      res.status(403).json({ message: 'You are not authorized to review this request' });
      return;
    }

    if (correction.status !== 'pending') {
      res.status(409).json({ message: `Request is already ${correction.status}` });
      return;
    }

    // Apply the corrected checkout to the attendance record
 const attendance = await Attendance.findById(correction.attendanceId);
    if (!attendance) { res.status(404).json({ message: 'Attendance record not found' }); return; }

    // Requests sent before a check-out was compulsory must not confirm the 11:59 PM placeholder.
    if (needsReview(attendance) && !correction.proposedCheckOut) {
      res.status(400).json({ message: 'This request has no check-out time. Reject it and ask for the actual check-out.' });
      return;
    }

    if (correction.proposedCheckIn)  attendance.checkIn  = correction.proposedCheckIn;
    if (correction.proposedCheckOut) attendance.checkOut = correction.proposedCheckOut;

    if (attendance.checkOut) {
      const hours = Math.round(
        ((attendance.checkOut.getTime() - attendance.checkIn.getTime()) / 3_600_000) * 100
      ) / 100;
      attendance.hoursWorked = hours;
      const owner = await User.findById(attendance.workspaceId).select('attendanceSettings');
      const settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
      const { requiredHours } = await requiredHoursOnDay(attendance.teamMemberId, attendance.date, settings);
      attendance.dayStatus = dayStatusFor(hours, settings, requiredHours);
    }

    attendance.correctionStatus = 'approved';
    attendance.requiresReview = false; // the times are now confirmed
    await attendance.save();

    correction.status     = 'approved';
    correction.reviewNote = reviewNote ?? undefined;
    correction.reviewedAt = new Date();
    await correction.save();

    // The leave deduction follows the corrected hours: still short stays deducted, a full day gives it back.
    const workspaceId = String(correction.workspaceId);
    const memberId = String(attendance.teamMemberId);
    if (memberId !== workspaceId) { // the owner has no leave balance
      await syncDeduction(workspaceId, memberId, attendance.date, attendance.hoursWorked ?? 0, 'correction_approved');
      await returnLeaveForWorkedDay(workspaceId, memberId, attendance.date);
    }

    await createActivityNotification({
      workspaceId: String(correction.workspaceId),
      actorId: String(userId),
      baseRecipientIds: [String(correction.requestedBy)],
      module: 'attendanceCorrection',
      entityId: String(correction._id),
      event: 'approved',
      title: 'Attendance correction approved',
      message: 'Your attendance correction request was approved',
      link: `/dashboard/attendance?openId=${correction._id}`,
    });

    res.json({ message: 'Correction approved and attendance updated', attendance: withHoursLabel(attendance), correction });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Reviewer: Reject correction ──────────────────────────────────────────────
export async function rejectCorrection(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType } = req as any;
    const { correctionId } = req.params;
    const { reviewNote } = req.body;

    const correction = await AttendanceCorrectionRequest.findById(correctionId);
    if (!correction) { res.status(404).json({ message: 'Correction request not found' }); return; }

    // The owner can always act on any request in their own workspace.
    // Otherwise, only the assigned reviewer can act.
    const isOwnerOverride =
      accountType === 'owner' && correction.workspaceId.toString() === userId;

    const isAssignedReviewer =
      correction.reviewerId.toString() === userId &&
      correction.reviewerModel === (accountType === 'owner' ? 'User' : 'TeamMember');

    if (!isOwnerOverride && !isAssignedReviewer) {
      res.status(403).json({ message: 'You are not authorized to review this request' });
      return;
    }

    if (correction.status !== 'pending') {
      res.status(409).json({ message: `Request is already ${correction.status}` });
      return;
    }

    correction.status     = 'rejected';
    correction.reviewNote = reviewNote ?? undefined;
    correction.reviewedAt = new Date();
    await correction.save();

    // Allow member to re-submit — mark attendance back to 'rejected' for correctionStatus
    const attendance = await Attendance.findById(correction.attendanceId);
    if (attendance) {
      attendance.correctionStatus = 'rejected';
      await attendance.save();
    }

    await createActivityNotification({
      workspaceId: String(correction.workspaceId),
      actorId: String(userId),
      baseRecipientIds: [String(correction.requestedBy)],
      module: 'attendanceCorrection',
      entityId: String(correction._id),
      event: 'rejected',
      title: 'Attendance correction rejected',
      message: 'Your attendance correction request was rejected',
      link: `/dashboard/attendance?openId=${correction._id}`,
    });

    res.json({ message: 'Correction rejected', correction });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Team member: Get my correction requests ──────────────────────────────────

export async function getMyCorrectionRequests(req: Request, res: Response): Promise<void> {
  try {
    const memberId = (req as any).userId;

    const corrections = await AttendanceCorrectionRequest.find({ requestedBy: memberId })
      .populate('attendanceId', 'date checkIn checkOut shiftSnapshot')
      .populate('reviewerId', 'name email')
      .sort({ createdAt: -1 });

    res.json({ total: corrections.length, corrections });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}