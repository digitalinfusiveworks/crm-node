import { Request, Response } from 'express';
import WFHRequest from '../models/WFHRequest';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import mongoose from 'mongoose';
import { startOfISTDay, todayISTDate, istMonthRange, istDateKey } from '../utils/istDate';
import { createActivityNotification } from '../services/notificationService';
import { countWorkingDays } from './leave';
import { getHolidayMap, holidayDateFromKey, isValidDateKey } from '../services/holidayService';
import {
  WFH_HALF_DAY_PERIODS, WfhHalfDayPeriod,
  effectiveWfhLimit, validateWfhLimitInput, wfhRequestsConflict, wfhDurationLabel,
  wfhDaysByMonth, checkWfhMonthlyAllowance, wfhAllowanceMessage, wfhMonthLabel,
} from '../utils/wfhRules';
import { workingDateKeys } from '../utils/workingDays';
import { wfhUsedByMonth } from '../services/wfhAllowance';
import { grants } from '../utils/permissionKey';
import { markTodayAsWfh } from '../services/wfhDay';
import LeaveRequest from '../models/LeaveRequest';
import { approvedPlaces, loadPolicy } from '../services/geofenceService';
import { logWfhHistory } from './wfhLifecycle';
import { recheckAfterWfh } from '../services/autoDeductions';
import { getWeeklyOffDaysByMember, sameOffDays } from '../services/weeklyOff';
import { isAdminMember, ownerPerson } from '../services/selfApproval';

// ─── Member: Submit WFH request ───────────────────────────────────────────────
// POST /api/attendance/wfh/request
export async function submitWFHRequest(req: Request, res: Response): Promise<void> {
  try {
    const memberId    = (req as any).userId;
    const workspaceId = (req as any).workspaceId;
    const isOwner     = (req as any).accountType === 'owner';

    const { startDate: startStr, reason, isHalfDay: halfRaw, halfDayPeriod } = req.body;
    const isHalfDay = halfRaw === true || halfRaw === 'true';
    // A half-day request is always a single day, so the end date is optional there.
    const endStr = req.body.endDate ?? (isHalfDay ? startStr : undefined);

    if (!startStr || !endStr || !reason) {
      res.status(400).json({ message: 'startDate, endDate and reason are required' });
      return;
    }
    if (isHalfDay && !WFH_HALF_DAY_PERIODS.includes(halfDayPeriod)) {
      res.status(400).json({ message: 'halfDayPeriod must be "morning" or "afternoon" for a half-day request' });
      return;
    }

    const owner = await User.findById(workspaceId).select('wfhSettings');
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }

    // The switch and the monthly allowance limit staff self-service; they don't apply to the owner.
    if (!isOwner && !owner.wfhSettings?.enabled) {
      res.status(400).json({ message: 'Work From Home requests are not enabled for this workspace' });
      return;
    }

    const startDate = startOfISTDay(new Date(startStr));
    const endDate   = startOfISTDay(new Date(endStr));
    const today     = todayISTDate();

    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      res.status(400).json({ message: 'Invalid startDate or endDate' });
      return;
    }
    if (startDate < today) {
      res.status(400).json({ message: 'WFH cannot be requested for past dates' });
      return;
    }
    if (endDate < startDate) {
      res.status(400).json({ message: 'endDate must be on or after startDate' });
      return;
    }

    if (isHalfDay && startDate.getTime() !== endDate.getTime()) {
      res.status(400).json({ message: 'A half-day request must be on a single day (startDate === endDate)' });
      return;
    }

    const member: any = isOwner ? null : await TeamMember.findById(memberId);
    if (!isOwner && !member) { res.status(404).json({ message: 'Team member not found' }); return; }
    const selfApproved = isOwner || await isAdminMember(member);

    // Days are counted by the person's OWN shift (its days off), or the workspace default if they have none.
    const { byMember } = await getWeeklyOffDaysByMember(String(workspaceId), [{ _id: memberId, shiftId: member?.shiftId }]);
    const weeklyOffDays = byMember.get(String(memberId)) ?? [];
    const holidays = await getHolidayMap(workspaceId, startDate, endDate);
    const workingDays = countWorkingDays(startDate, endDate, weeklyOffDays, holidays);
    if (workingDays === 0) {
      res.status(400).json({ message: 'Selected date range has no working days' });
      return;
    }
    const totalDays = isHalfDay ? 0.5 : workingDays;

    // A morning and an afternoon half-day on the same date can coexist; anything else that
    // touches the same day(s) cannot.
    const candidates = await WFHRequest.find({
      requestedBy: memberId,
      status: { $in: ['pending', 'approved'] },
      startDate: { $lte: endDate },
      endDate:   { $gte: startDate },
    });
    const wanted = { startDate, endDate, isHalfDay, halfDayPeriod: isHalfDay ? (halfDayPeriod as WfhHalfDayPeriod) : null };
    if (candidates.some((c) => wfhRequestsConflict(wanted, c))) {
      res.status(409).json({ message: 'You already have a WFH request covering those dates' });
      return;
    }

    // Monthly allowance: the person's own number (set by an admin) wins over the workspace default. What they have
    // already used or have pending in each month the request touches is added to this request. No cap on how long
    // ONE request is — only on the month's total. (Admin "Assign WFH" is not subject to this.)
    const { limit: maxDays, isCustom } = effectiveWfhLimit(
      member?.wfhMaxDaysPerRequest, owner.wfhSettings?.maxDaysPerRequest ?? 1,
    );
    const perDay = isHalfDay ? 0.5 : 1;
    const sameMonth = istDateKey(startDate).slice(0, 7) === istDateKey(endDate).slice(0, 7);
    const requested = sameMonth
      ? { [istDateKey(startDate).slice(0, 7)]: totalDays }
      : wfhDaysByMonth(workingDateKeys(startDate, endDate, weeklyOffDays, holidays), perDay);
    const usedByMonth = await wfhUsedByMonth(workspaceId, memberId, weeklyOffDays, Object.keys(requested));
    const breach = checkWfhMonthlyAllowance(maxDays, usedByMonth, requested);
    if (!isOwner && !breach.ok) {
      res.status(400).json({ message: wfhAllowanceMessage(breach, isCustom) });
      return;
    }

    const onLeave = await LeaveRequest.findOne({
      requestedBy: memberId, status: 'approved', isHalfDay: { $ne: true },
      startDate: { $lte: endDate }, endDate: { $gte: startDate },
    });
    if (onLeave) { res.status(409).json({ message: 'You have approved leave on those dates' }); return; }

    // With WFH geo-fencing on, attendance is only possible from an approved location, so one must exist.
    const { policy } = await loadPolicy(String(workspaceId));
    let place: any = null;
    if (policy.wfhEnabled) {
      const approved = await approvedPlaces(String(memberId), String(workspaceId));
      if (!approved.length) {
        res.status(400).json({ code: 'WFH_LOCATION_NOT_APPROVED', message: 'Add a WFH location and get it approved before requesting Work From Home' });
        return;
      }
      const wanted = req.body.placeId;
      place = wanted ? approved.find((p) => String(p._id) === String(wanted)) : approved.length === 1 ? approved[0] : null;
      if (!place) {
        res.status(400).json({ code: 'WFH_LOCATION_NOT_APPROVED', message: wanted ? 'That location is not approved for you' : 'Choose the location you will work from' });
        return;
      }
    }

    // Reviewer = reporting manager if assigned, else falls back to the workspace owner
    // The owner and Admins review their own.
    let reviewerId    = selfApproved ? memberId : member.reportingManager;
    let reviewerModel = selfApproved ? (isOwner ? 'User' : 'TeamMember') : member.reportingManagerModel;
    if (!reviewerId || !reviewerModel || (!selfApproved && String(reviewerId) === String(memberId))) {
      reviewerId    = workspaceId;
      reviewerModel = 'User';
    }

    const wfhRequest = await WFHRequest.create({
      workspaceId,
      requestedBy: memberId,
      startDate,
      endDate,
      totalDays,
      isHalfDay,
      halfDayPeriod: isHalfDay ? halfDayPeriod : null,
      reason,
      ...(place ? { placeId: place._id, placeLabel: place.label } : {}),
      status: selfApproved ? 'approved' : 'pending',
      ...(selfApproved ? { reviewedAt: new Date() } : {}),
      reviewerId,
      reviewerModel,
      ...(typeof req.body.remarks === 'string' && req.body.remarks.trim() ? { remarks: req.body.remarks.trim().slice(0, 500) } : {}),
    });
    await logWfhHistory(wfhRequest._id, String(memberId), 'submitted', reason);

    if (selfApproved) {
      await logWfhHistory(wfhRequest._id, String(memberId), 'approved');
      try {
        await markTodayAsWfh([memberId], startDate, endDate);
      } catch (tagErr) {
        console.error('[wfh/submit] could not mark today\'s attendance as WFH (request itself saved):', tagErr);
      }
      res.status(201).json({ message: 'WFH approved', wfhRequest });
      return;
    }

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String(memberId),
      baseRecipientIds: [String(reviewerId)],
      module: 'wfhRequest',
      entityId: String(wfhRequest._id),
      event: 'submitted',
      title: 'WFH request awaiting your approval',
      message: `A work-from-home request for ${wfhDurationLabel(totalDays, isHalfDay, wanted.halfDayPeriod)} needs your review`,
      link: `/dashboard/wfh?openId=${wfhRequest._id}`,
    });

    res.status(201).json({ message: 'WFH request submitted', wfhRequest });
  } catch (err: any) {
    console.error('[wfh/submit]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** The owner isn't a TeamMember, so their rows come back from populate with no requester. */
async function withOwnerNames(rows: any[], workspaceId: string): Promise<any[]> {
  const blank = rows.filter((r) => r.requestedBy === null);
  if (!blank.length) return rows;
  const mine = new Set((await WFHRequest.find({ _id: { $in: blank.map((r) => r._id) }, requestedBy: workspaceId }).distinct('_id')).map(String));
  if (!mine.size) return rows;
  const owner = await ownerPerson(workspaceId);
  return rows.map((r) => (mine.has(String(r._id)) ? { ...(r.toObject?.() ?? r), requestedBy: owner } : r));
}

// ─── Member: My WFH requests ───────────────────────────────────────────────────
// GET /api/attendance/wfh/my?status=pending
export async function getMyWFHRequests(req: Request, res: Response): Promise<void> {
  try {
    const memberId = (req as any).userId;
    const { status } = req.query as { status?: string };

    const filter: Record<string, any> = { requestedBy: memberId };
    if (status) filter.status = status;

    const requests = await WFHRequest.find(filter)
      .populate('reviewerId', 'name email')
      .sort({ createdAt: -1 });

    res.json({ total: requests.length, requests });
  } catch (err: any) {
    console.error('[wfh/myRequests]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Member: Cancel a pending WFH request ─────────────────────────────────────
// DELETE /api/attendance/wfh/request/:id
export async function cancelWFHRequest(req: Request, res: Response): Promise<void> {
  try {
    const memberId = (req as any).userId;

    const wfhRequest = await WFHRequest.findOne({ _id: req.params.id, requestedBy: memberId });
    if (!wfhRequest) { res.status(404).json({ message: 'WFH request not found' }); return; }
    if (wfhRequest.status !== 'pending') {
      res.status(400).json({ message: 'Only pending requests can be cancelled' });
      return;
    }

    wfhRequest.status = 'cancelled';
    await wfhRequest.save();
    await logWfhHistory(wfhRequest._id, String(memberId), 'cancelled');

    res.json({ message: 'WFH request cancelled', wfhRequest });
  } catch (err: any) {
    console.error('[wfh/cancel]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Reviewer: Pending WFH requests queue ─────────────────────────────────────
// GET /api/attendance/wfh/pending
// Owner sees everything in the workspace. A member sees requests assigned to
// them as reviewer — unless they hold team:read permission, in which case they
// see the full workspace queue too (same visibility an owner has).
export async function getPendingWFHRequests(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType, workspaceId } = req as any;

    let filter: Record<string, any>;

    if (accountType === 'owner') {
      filter = { workspaceId: userId, status: 'pending' };
    } else {
      const member = await TeamMember.findById(userId).select('permissions');
      const hasTeamAccess = grants(member?.permissions, 'team', 'read');

      filter = hasTeamAccess
        ? { workspaceId, status: 'pending' }
        : { reviewerId: userId, reviewerModel: 'TeamMember', status: 'pending' };
    }

    const requests = await WFHRequest.find(filter)
      .populate({
        path: 'requestedBy',
        select: 'name email role',
        populate: { path: 'role', select: 'name' },
      })
      .populate('reviewerId', 'name email')
      .sort({ createdAt: 1 });

    res.json({ total: requests.length, requests });
  } catch (err: any) {
    console.error('[wfh/pending]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Reviewer: Approve WFH request ────────────────────────────────────────────
// PATCH /api/attendance/wfh/:id/approve
export async function approveWFHRequest(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType } = req as any;
    const { reviewNote } = req.body;

    const wfhRequest = await WFHRequest.findById(req.params.id);
    if (!wfhRequest) { res.status(404).json({ message: 'WFH request not found' }); return; }

    const isOwnerOverride = accountType === 'owner' && wfhRequest.workspaceId.toString() === userId;
    const isAssignedReviewer =
      wfhRequest.reviewerId?.toString() === userId &&
      wfhRequest.reviewerModel === (accountType === 'owner' ? 'User' : 'TeamMember');

    const isOwnRequest = accountType === 'member' && String(wfhRequest.requestedBy) === String(userId);
    if (isOwnRequest || (!isOwnerOverride && !isAssignedReviewer)) {
      res.status(403).json({ code: 'UNAUTHORIZED_APPROVER', message: 'You are not authorized to review this request' });
      return;
    }
    if (wfhRequest.status !== 'pending') {
      res.status(409).json({ message: `Request is already ${wfhRequest.status}` });
      return;
    }
    const requestedById = wfhRequest.requestedBy.toString();

    wfhRequest.status     = 'approved';
    wfhRequest.reviewNote = reviewNote ?? undefined;
    wfhRequest.reviewedAt = new Date();
    await wfhRequest.save();
    await logWfhHistory(wfhRequest._id, String(userId), 'approved', reviewNote);

    // If they already checked in today (as "present"), show today as WFH now that it's approved.
    try {
      await markTodayAsWfh([wfhRequest.requestedBy], wfhRequest.startDate, wfhRequest.endDate);
    } catch (tagErr) {
      console.error('[wfh/approve] could not mark today\'s attendance as WFH (approval itself succeeded):', tagErr);
    }

    // A half day approved after the night job ran lowers the hours that were owed that day.
    if (wfhRequest.isHalfDay) {
      try {
        await recheckAfterWfh(wfhRequest.requestedBy, wfhRequest.workspaceId, wfhRequest.startDate);
      } catch (dedErr) {
        console.error('[wfh/approve] could not re-check the auto-deduction (approval itself succeeded):', dedErr);
      }
    }

    const populated = await wfhRequest.populate([
      { path: 'requestedBy', select: 'name email role', populate: { path: 'role', select: 'name' } },
      { path: 'reviewerId', select: 'name email' },
    ]);

    res.json({ message: 'WFH request approved', wfhRequest: populated });

    try {
      await createActivityNotification({
        workspaceId: String(wfhRequest.workspaceId),
        actorId: String(userId),
        baseRecipientIds: [requestedById],
        module: 'wfhRequest',
        entityId: String(wfhRequest._id),
        event: 'approved',
        title: 'WFH request approved',
        message: `Your work-from-home request for ${wfhDurationLabel(wfhRequest.totalDays, wfhRequest.isHalfDay, wfhRequest.halfDayPeriod)} was approved`,
        link: `/dashboard/wfh?openId=${wfhRequest._id}`,
      });
    } catch (notifyErr) {
      console.error('[wfh/approve] notification failed (approval itself succeeded):', notifyErr);
    }
  } catch (err: any) {
    console.error('[wfh/approve]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Reviewer: Reject WFH request ─────────────────────────────────────────────
// PATCH /api/attendance/wfh/:id/reject
export async function rejectWFHRequest(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType } = req as any;
    const { reviewNote } = req.body;

    const wfhRequest = await WFHRequest.findById(req.params.id);
    if (!wfhRequest) { res.status(404).json({ message: 'WFH request not found' }); return; }

    const isOwnerOverride = accountType === 'owner' && wfhRequest.workspaceId.toString() === userId;
    const isAssignedReviewer =
      wfhRequest.reviewerId?.toString() === userId &&
      wfhRequest.reviewerModel === (accountType === 'owner' ? 'User' : 'TeamMember');

    const isOwnRequest = accountType === 'member' && String(wfhRequest.requestedBy) === String(userId);
    if (isOwnRequest || (!isOwnerOverride && !isAssignedReviewer)) {
      res.status(403).json({ code: 'UNAUTHORIZED_APPROVER', message: 'You are not authorized to review this request' });
      return;
    }
    if (wfhRequest.status !== 'pending') {
      res.status(409).json({ message: `Request is already ${wfhRequest.status}` });
      return;
    }

    if (typeof reviewNote !== 'string' || !reviewNote.trim()) {
      res.status(400).json({ message: 'Give a reason for rejecting this request' });
      return;
    }

    const requestedById = wfhRequest.requestedBy.toString();

    wfhRequest.status     = 'rejected';
    wfhRequest.reviewNote = reviewNote.trim();
    wfhRequest.reviewedAt = new Date();
    await wfhRequest.save();
    await logWfhHistory(wfhRequest._id, String(userId), 'rejected', reviewNote.trim());

    const populated = await wfhRequest.populate([
      { path: 'requestedBy', select: 'name email role', populate: { path: 'role', select: 'name' } },
      { path: 'reviewerId', select: 'name email' },
    ]);

    res.json({ message: 'WFH request rejected', wfhRequest: populated });

    try {
      await createActivityNotification({
        workspaceId: String(wfhRequest.workspaceId),
        actorId: String(userId),
        baseRecipientIds: [requestedById],
        module: 'wfhRequest',
        entityId: String(wfhRequest._id),
        event: 'rejected',
        title: 'WFH request rejected',
        message: `Your work-from-home request for ${wfhDurationLabel(wfhRequest.totalDays, wfhRequest.isHalfDay, wfhRequest.halfDayPeriod)} was rejected`,
        link: `/dashboard/wfh?openId=${wfhRequest._id}`,
      });
    } catch (notifyErr) {
      console.error('[wfh/reject] notification failed (rejection itself succeeded):', notifyErr);
    }
  } catch (err: any) {
    console.error('[wfh/reject]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: All WFH requests in workspace ─────────────────────────────────────
// GET /api/attendance/wfh/requests?status=pending&memberId=xxx&month=2026-07
// Owner, or a team member holding team:read permission (route-gated).
export async function getAllWFHRequests(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { status, memberId, month } = req.query as Record<string, string | undefined>;

    const page  = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 10));

    const filter: Record<string, any> = { workspaceId };
    // 'decided' is the History tab: everything that is no longer waiting.
    if (status) filter.status = status === 'decided' ? { $in: ['approved', 'rejected', 'cancelled', 'revoked'] } : status;
    if (memberId) filter.requestedBy = memberId;
    if (month) {
      const { from, to } = istMonthRange(month);
      filter.startDate = { $lte: to };
      filter.endDate   = { $gte: from };
    }

    const total = await WFHRequest.countDocuments(filter);

    const requests = await WFHRequest.find(filter)
      .populate({
        path: 'requestedBy',
        select: 'name email role',
        populate: { path: 'role', select: 'name' },
      })
      .populate('reviewerId', 'name email')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    res.json({ total, page, limit, requests: await withOwnerNames(requests, String(workspaceId)) });
  } catch (err: any) {
    console.error('[wfh/getAllRequests]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Any workspace user: Read WFH settings ────────────────────────────────────
// GET /api/attendance/wfh/settings
export async function getWFHSettings(req: Request, res: Response): Promise<void> {
  try {
    const { workspaceId, userId, accountType } = req as any;
    const owner = await User.findById(workspaceId).select('wfhSettings');
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }

    // For a team member, also say what THEIR allowance is (an admin may have raised or lowered it).
    let override: number | null | undefined = null;
    let member: any = null;
    if (accountType === 'member') {
      member = await TeamMember.findById(userId).select('wfhMaxDaysPerRequest shiftId');
      override = member?.wfhMaxDaysPerRequest;
    }
    const { limit, isCustom } = effectiveWfhLimit(override, owner.wfhSettings.maxDaysPerRequest);

    // "Used 1 of 2 this month" for the form. Best effort: the settings still load if this can't be worked out.
    let monthlyUsage: { month: string; label: string; used: number; limit: number; remaining: number } | null = null;
    if (member) {
      try {
        const month = istDateKey(new Date()).slice(0, 7);
        const { byMember } = await getWeeklyOffDaysByMember(String(workspaceId), [{ _id: userId, shiftId: member.shiftId }]);
        const used = (await wfhUsedByMonth(workspaceId, userId, byMember.get(String(userId)) ?? [], [month]))[month] ?? 0;
        monthlyUsage = { month, label: wfhMonthLabel(month), used, limit, remaining: Math.max(0, limit - used) };
      } catch (e) {
        console.error('[wfh/getSettings] could not work out monthly usage', e);
      }
    }

    res.json({
      wfhSettings: owner.wfhSettings,
      effectiveMaxDaysPerRequest: limit,   // legacy name, same number
      effectiveMaxDaysPerMonth: limit,
      hasCustomLimit: isCustom,
      monthlyUsage,
    });
  } catch (err: any) {
    console.error('[wfh/getSettings]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Owner: Update WFH settings ───────────────────────────────────────────────
// PUT /api/attendance/wfh/settings
export async function updateWFHSettings(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { enabled, maxDaysPerRequest } = req.body;

    if (maxDaysPerRequest != null) {
      if (typeof maxDaysPerRequest !== 'number' || maxDaysPerRequest < 1 || maxDaysPerRequest > 365) {
        res.status(400).json({ message: 'maxDaysPerRequest must be a number between 1 and 365' });
        return;
      }
    }

    const owner = await User.findById(workspaceId);
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }

    if (enabled != null) owner.wfhSettings.enabled = Boolean(enabled);
    if (maxDaysPerRequest != null) owner.wfhSettings.maxDaysPerRequest = maxDaysPerRequest;
    await owner.save();

    res.json({ message: 'WFH settings updated', wfhSettings: owner.wfhSettings });
  } catch (err: any) {
    console.error('[wfh/updateSettings]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Owner/Admin: per-person WFH limits ───────────────────────────────────────
// GET /api/attendance/wfh/limits
// Every active team member with the limit that applies to them (own override, or the workspace default).
export async function getWFHLimits(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const owner = await User.findById(workspaceId).select('wfhSettings');
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }
    const defaultLimit = owner.wfhSettings.maxDaysPerRequest;

    const members = await TeamMember.find({ invitedBy: workspaceId, status: 'active', isDeleted: { $ne: true } })
      .select('name email role wfhMaxDaysPerRequest')
      .populate('role', 'name')
      .sort({ name: 1 });

    res.json({
      defaultMaxDaysPerRequest: defaultLimit,
      members: members.map((m) => {
        const { limit, isCustom } = effectiveWfhLimit(m.wfhMaxDaysPerRequest, defaultLimit);
        return {
          _id: m._id,
          name: m.name,
          email: m.email,
          roleName: (m.role as any)?.name ?? null,
          customLimit: isCustom ? limit : null,
          effectiveLimit: limit,
        };
      }),
    });
  } catch (err: any) {
    console.error('[wfh/getLimits]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/attendance/wfh/limits/:memberId   body: { maxDaysPerRequest: number | null }
// Raise (or lower) one person's limit; null puts them back on the workspace default.
export async function setMemberWFHLimit(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const parsed = validateWfhLimitInput(req.body?.maxDaysPerRequest === undefined ? undefined : req.body.maxDaysPerRequest);
    if (!parsed.ok) { res.status(400).json({ message: parsed.message }); return; }

    const member = await TeamMember.findOne({ _id: req.params.memberId, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!member) { res.status(404).json({ message: 'Team member not found' }); return; }

    const owner = await User.findById(workspaceId).select('wfhSettings');
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }

    member.wfhMaxDaysPerRequest = parsed.value;
    await member.save();

    const { limit, isCustom } = effectiveWfhLimit(member.wfhMaxDaysPerRequest, owner.wfhSettings.maxDaysPerRequest);
    res.json({
      message: isCustom ? 'WFH limit updated' : 'WFH limit reset to the workspace default',
      member: { _id: member._id, name: member.name, customLimit: isCustom ? limit : null, effectiveLimit: limit },
    });
  } catch (err: any) {
    console.error('[wfh/setMemberLimit]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Owner/Admin: calendar facts for the "Assign WFH" date picker ─────────────
// GET /api/attendance/wfh/calendar[?from=YYYY-MM-DD&to=YYYY-MM-DD]
// The days a person can NOT be given WFH on: the workspace's weekly-off days and its public holidays. It is
// read with the same helpers that validate a request, so the picker can never offer a day the server refuses.
// `today` is the server's IST date — "past" means past in IST, whatever the admin's browser clock says.
// With no dates it covers the current IST month through twelve months ahead, and says which window it chose
// (`from` / `to`), so the browser never has to guess from its own clock.
const MAX_CALENDAR_SPAN_DAYS = 400;
const DAY_MS = 24 * 60 * 60 * 1000;

function defaultCalendarWindow(): { from: string; to: string } {
  const [y, m] = istDateKey(new Date()).split('-').map(Number);
  const pad = (n: number) => String(n).padStart(2, '0');
  const lastDay = new Date(Date.UTC(y, m - 1 + 13, 0)); // last day of the month twelve months on
  return { from: `${y}-${pad(m)}-01`, to: lastDay.toISOString().slice(0, 10) };
}

export async function getWFHCalendar(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const asked = req.query.from !== undefined || req.query.to !== undefined;
    const { from, to } = asked
      ? { from: String(req.query.from ?? ''), to: String(req.query.to ?? '') }
      : defaultCalendarWindow();

    if (!isValidDateKey(from) || !isValidDateKey(to)) {
      res.status(400).json({ message: 'from and to must be dates in YYYY-MM-DD format' });
      return;
    }
    const fromDate = holidayDateFromKey(from);
    const toDate   = holidayDateFromKey(to);
    if (toDate < fromDate) { res.status(400).json({ message: 'to must be on or after from' }); return; }
    if ((toDate.getTime() - fromDate.getTime()) / DAY_MS + 1 > MAX_CALENDAR_SPAN_DAYS) {
      res.status(400).json({ message: `Ask for at most ${MAX_CALENDAR_SPAN_DAYS} days at a time` });
      return;
    }

    const members: any[] = await TeamMember.find({ invitedBy: workspaceId, status: 'active', isDeleted: { $ne: true } })
      .select('shiftId')
      .lean();
    const [{ defaultOff: weeklyOffDays, byMember }, holidays] = await Promise.all([
      getWeeklyOffDaysByMember(String(workspaceId), members),
      getHolidayMap(workspaceId, fromDate, toDate),
    ]);

    // Only people whose days off DIFFER from the workspace default are listed — everyone else follows `weeklyOffDays`.
    const memberWeeklyOff: Record<string, number[]> = {};
    byMember.forEach((off, id) => { if (!sameOffDays(off, weeklyOffDays)) memberWeeklyOff[id] = off; });

    res.json({
      today: istDateKey(new Date()),
      from, to,
      weeklyOffDays,
      memberWeeklyOff,
      holidays: [...holidays].map(([date, h]) => ({ date, name: h.name })).sort((a, b) => a.date.localeCompare(b.date)),
    });
  } catch (err: any) {
    console.error('[wfh/calendar]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Owner/Admin: assign WFH directly ─────────────────────────────────────────
// POST /api/attendance/wfh/assign
// body: { memberIds: string[], startDate, endDate?, isHalfDay?, halfDayPeriod?, reason? }   (dates are YYYY-MM-DD)
//
// Creates one request per person, ALREADY APPROVED — nobody has to review it. Differences from a member's own request:
//  - the per-request day limit does not apply (the limit is there to restrict self-service; an admin decides),
//  - it works even when members' own WFH requests are switched off in settings,
//  - weekends, the workspace's weekly-off days and public holidays are skipped exactly as for a member's request.
// People who can't be assigned (not an active member, or already have WFH on those days) are reported back in
// `skipped` instead of failing the whole call; if nobody at all could be assigned the response is a 409.
const MAX_ASSIGN_MEMBERS = 200;
const MAX_ASSIGN_SPAN_DAYS = 366;

export async function assignWFH(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType, workspaceId } = req as any;
    const { memberIds, startDate: startStr, isHalfDay: halfRaw, halfDayPeriod } = req.body ?? {};
    const isHalfDay = halfRaw === true || halfRaw === 'true';
    const endStr = req.body?.endDate ?? startStr; // one day: endDate may be left out
    const note = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

    if (!Array.isArray(memberIds) || memberIds.length === 0) {
      res.status(400).json({ message: 'Select at least one person' });
      return;
    }
    const ids: string[] = [...new Set<string>(memberIds.map(String))];
    if (ids.length > MAX_ASSIGN_MEMBERS) {
      res.status(400).json({ message: `You can assign up to ${MAX_ASSIGN_MEMBERS} people at once` });
      return;
    }
    if (!ids.every((id) => mongoose.isValidObjectId(id))) {
      res.status(400).json({ message: 'Invalid member id' });
      return;
    }
    if (!isValidDateKey(startStr) || !isValidDateKey(endStr)) {
      res.status(400).json({ message: 'startDate and endDate must be dates in YYYY-MM-DD format' });
      return;
    }
    if (isHalfDay && !WFH_HALF_DAY_PERIODS.includes(halfDayPeriod)) {
      res.status(400).json({ message: 'halfDayPeriod must be "morning" or "afternoon" for a half-day assignment' });
      return;
    }

    const startDate = holidayDateFromKey(startStr);
    const endDate   = holidayDateFromKey(endStr);
    if (startDate < todayISTDate()) {
      res.status(400).json({ message: 'WFH cannot be assigned for past dates' });
      return;
    }
    if (endDate < startDate) {
      res.status(400).json({ message: 'endDate must be on or after startDate' });
      return;
    }
    if (isHalfDay && startDate.getTime() !== endDate.getTime()) {
      res.status(400).json({ message: 'A half-day assignment must be on a single day (startDate === endDate)' });
      return;
    }
    if ((endDate.getTime() - startDate.getTime()) / DAY_MS + 1 > MAX_ASSIGN_SPAN_DAYS) {
      res.status(400).json({ message: `A single assignment can cover at most ${MAX_ASSIGN_SPAN_DAYS} days` });
      return;
    }

    const holidays = await getHolidayMap(workspaceId, startDate, endDate);
    const period: WfhHalfDayPeriod | null = isHalfDay ? (halfDayPeriod as WfhHalfDayPeriod) : null;

    // Who is assigning (for the note, the notice and the reviewer fields).
    const actor: any = accountType === 'owner'
      ? await User.findById(userId).select('name')
      : await TeamMember.findById(userId).select('name');
    const actorName: string = actor?.name || 'An admin';

    // Only people who are active in THIS workspace can be assigned.
    const members: any[] = await TeamMember.find({
      _id: { $in: ids }, invitedBy: workspaceId, status: 'active', isDeleted: { $ne: true },
    }).select('name shiftId');
    const byId = new Map<string, any>(members.map((m) => [String(m._id), m]));

    // Each person works their own shift's days, so the number of WFH days is worked out per person.
    const { byMember: offByMember } = await getWeeklyOffDaysByMember(String(workspaceId), members);
    const workingFor = (m: any) => countWorkingDays(startDate, endDate, offByMember.get(String(m._id)) ?? [], holidays);
    if (members.length > 0 && members.every((m) => workingFor(m) === 0)) {
      res.status(400).json({ message: 'Selected date range has no working days' });
      return;
    }

    const skipped: Array<{ memberId: string; name: string | null; reason: string }> = [];
    ids.filter((id) => !byId.has(id)).forEach((id) =>
      skipped.push({ memberId: id, name: null, reason: 'Not an active member of this workspace' }));

    // Anyone who already has WFH (pending or approved) that clashes with these days is skipped.
    const existing: any[] = members.length === 0 ? [] : await WFHRequest.find({
      requestedBy: { $in: members.map((m) => m._id) },
      status: { $in: ['pending', 'approved'] },
      startDate: { $lte: endDate },
      endDate:   { $gte: startDate },
    }).select('requestedBy startDate endDate isHalfDay halfDayPeriod');

    const wanted = { startDate, endDate, isHalfDay, halfDayPeriod: period };
    const toCreate: Array<{ m: any; days: number }> = [];
    for (const m of members) {
      const working = workingFor(m);
      const clash = existing.some((e) => String(e.requestedBy) === String(m._id) && wfhRequestsConflict(wanted, e));
      if (working === 0) skipped.push({ memberId: String(m._id), name: m.name, reason: 'No working day for their shift in those dates' });
      else if (clash) skipped.push({ memberId: String(m._id), name: m.name, reason: 'Already has a WFH request on those dates' });
      else toCreate.push({ m, days: isHalfDay ? 0.5 : working });
    }

    if (toCreate.length === 0) {
      res.status(409).json({ message: 'Nobody could be assigned', assigned: [], skipped });
      return;
    }

    const now = new Date();
    const created: any[] = await WFHRequest.insertMany(toCreate.map(({ m, days }) => ({
      workspaceId,
      requestedBy: m._id,
      startDate, endDate, totalDays: days,
      isHalfDay,
      halfDayPeriod: period,
      reason: note || `Assigned by ${actorName}`,
      isAssigned: true,
      status: 'approved',
      reviewerId: userId,
      reviewerModel: accountType === 'owner' ? 'User' : 'TeamMember',
      reviewedAt: now,
    })));

    // Someone who already checked in today before this was assigned should show as WFH too.
    try {
      await markTodayAsWfh(toCreate.map(({ m }) => m._id), startDate, endDate);
    } catch (tagErr) {
      console.error('[wfh/assign] could not mark today\'s attendance as WFH (assignment itself succeeded):', tagErr);
    }

    const assigned = created.map((doc, i) => ({
      memberId: String(toCreate[i].m._id),
      name: toCreate[i].m.name,
      requestId: String(doc._id),
      totalDays: toCreate[i].days, // can differ person to person: each works their own shift
    }));
    const n = assigned.length;
    res.status(201).json({
      message: `WFH assigned to ${n} ${n === 1 ? 'person' : 'people'}`,
      // `totalDays` here is the largest any one person got; each person's own number is in `assigned`.
      assigned, skipped, totalDays: Math.max(...assigned.map((a) => a.totalDays)), startDate: startStr, endDate: endStr,
    });

    // In-app notice to each person (event "assigned" has no email template, so this never spends email credits).
    const when = startStr === endStr ? startStr : `${startStr} to ${endStr}`;
    for (const a of assigned) {
      try {
        await createActivityNotification({
          workspaceId: String(workspaceId),
          actorId: String(userId),
          baseRecipientIds: [a.memberId],
          module: 'wfhRequest',
          entityId: a.requestId,
          event: 'assigned',
          title: 'Work From Home assigned',
          message: `${actorName} assigned you work from home for ${wfhDurationLabel(a.totalDays, isHalfDay, period)} (${when})`,
          link: `/dashboard/wfh?openId=${a.requestId}`,
        });
      } catch (notifyErr) {
        console.error('[wfh/assign] notification failed (assignment itself succeeded):', notifyErr);
      }
    }
  } catch (err: any) {
    console.error('[wfh/assign]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

