import { Request, Response } from 'express';
import mongoose from 'mongoose';
import TimeLog, { TIMELOG_STATUSES } from '../models/TimeLog';
import Task from '../models/Task';
import Project from '../models/Project';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import Attendance from '../models/Attendance';
import { sendErrorResponse } from '../utils/errorResponse';
import { findVisibleProject, timeLogReadScope, isOwnerOrAdmin } from '../utils/projectVisibility';
import { resolveReviewer } from '../services/timeReview';
import { istDateKey, startOfISTDay, endOfISTDay, weekStartOfDateKey, addDaysToDateKey } from '../utils/istDate';
import { currentActor, resolveActorName, recalcTaskLoggedHours } from '../services/projectHelpers';
import { castFilter } from '../utils/mongoCast';
import { isTimeTrackingEnabled, QuotaExceededError } from '../utils/quotas';
import { createActivityNotification } from '../services/notificationService';

function fail(res: Response, err: any, tag: string): void {
  if (err instanceof QuotaExceededError) { res.status(403).json({ message: err.message, code: err.code, ...err.details }); return; }
  sendErrorResponse(res, err, tag);
}

function csv(v: any): string[] | null {
  if (v === undefined || v === null || v === '') return null;
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Membership check. You can only log time against a project you're a member
 * of — being able to SEE a workspace-visible project is not permission to
 * bill against it.
 */
async function isProjectMember(req: Request, project: any): Promise<boolean> {
  const userId = String((req as any).userId);
  if (String(project.ownerId) === userId) return true;
  return (project.members || []).some((m: any) => String(m.memberId) === userId);
}

async function ensureTimeTracking(req: Request, res: Response, project: any): Promise<boolean> {
  const workspaceId = (req as any).workspaceId;
  if (!(await isTimeTrackingEnabled(workspaceId))) {
    res.status(403).json({ message: 'Time tracking is not available on your plan.', code: 'TIME_TRACKING_UNAVAILABLE' });
    return false;
  }
  if (!project.settings?.enableTimeTracking) {
    res.status(422).json({ message: 'Time tracking is turned off for this project.', code: 'TIME_TRACKING_DISABLED' });
    return false;
  }
  return true;
}

// ─── MANUAL ENTRY ───────────────────────────────────────────────────────────

/**
 * Time is tracked automatically from task status (services/autoTimer.ts), so
 * nobody - member, admin or owner - adds, starts or submits time by hand.
 * These handlers stay so old clients get a clear answer instead of a 404.
 */
export function timeIsAutomatic(_req: Request, res: Response): void {
  res.status(403).json({
    message: 'Time is tracked automatically from task status. It cannot be added or started by hand.',
    code: 'TIME_IS_AUTOMATIC',
  });
}

/** Kept for reference only - no route points at it any more. See timeIsAutomatic. */
export async function createTimeLog(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { projectId, taskId, minutes, hours, date, description, billable, startedAt } = req.body ?? {};

    if (!projectId) { res.status(400).json({ message: 'projectId is required' }); return; }

    const durationMinutes = minutes != null ? Number(minutes) : hours != null ? Math.round(Number(hours) * 60) : NaN;
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      res.status(400).json({ message: 'minutes (or hours) must be a positive number' }); return;
    }
    if (durationMinutes > 24 * 60) {
      res.status(422).json({ message: 'A single entry cannot exceed 24 hours' }); return;
    }

    const project = await findVisibleProject(req, workspaceId, String(projectId));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await ensureTimeTracking(req, res, project))) return;
    if (!(await isProjectMember(req, project))) {
      res.status(403).json({
        message: 'You can only log time against a project you are a member of. Ask a project manager to add you.',
        code: 'NOT_A_PROJECT_MEMBER',
      });
      return;
    }

    if (taskId) {
      const task = await Task.findOne({ _id: taskId, projectId: project._id, isDeleted: false }).select('_id').lean();
      if (!task) { res.status(404).json({ message: 'Task not found in that project' }); return; }
    }

    const actor = currentActor(req);
    const when = startedAt ? new Date(startedAt) : (date ? new Date(String(date)) : new Date());

    const log = await TimeLog.create({
      workspaceId,
      projectId: project._id,
      taskId: taskId ?? null,
      memberId: actor.id,
      memberModel: actor.model,
      // Computed once, at write time, so a backdated entry lands in the right
      // week and the timesheet is a simple group-by.
      dateKey: istDateKey(when),
      startedAt: when,
      endedAt: new Date(when.getTime() + durationMinutes * 60000),
      durationMinutes,
      description,
      billable: billable ?? project.billing?.billable ?? false,
      source: 'manual',
      status: project.settings?.requireTimeApproval ? 'draft' : 'approved',
    });

    if (taskId) await recalcTaskLoggedHours(taskId);

    res.status(201).json({ timeLog: log });
  } catch (err: any) {
    fail(res, err, '[timeLogs/create]');
  }
}

/** Cached loggedHours, including subtasks so estimate-vs-actual works at either level. */
// recalcTaskLoggedHours lives in services/projectHelpers (the idle-timer job needs it too).

// ─── TIMER ──────────────────────────────────────────────────────────────────

export async function startTimer(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { projectId, taskId, description, billable } = req.body ?? {};

    let resolvedProjectId = projectId;
    if (!resolvedProjectId && taskId) {
      const task = await Task.findOne({ _id: taskId, workspaceId, isDeleted: false }).select('projectId').lean();
      resolvedProjectId = task?.projectId;
    }
    if (!resolvedProjectId) { res.status(400).json({ message: 'projectId (or taskId) is required' }); return; }

    const project = await findVisibleProject(req, workspaceId, String(resolvedProjectId));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await ensureTimeTracking(req, res, project))) return;
    if (!(await isProjectMember(req, project))) {
      res.status(403).json({ message: 'You can only log time against a project you are a member of.', code: 'NOT_A_PROJECT_MEMBER' }); return;
    }

    // When the caller names a project AND a task, the task must belong to that
    // project (createTimeLog already enforces this). Otherwise hours would be
    // credited to a task in a project the caller may not even be able to see.
    // (If the project was derived from the task above, it matches by definition.)
    if (taskId && projectId) {
      const task = await Task.findOne({ _id: taskId, projectId: project._id, isDeleted: false }).select('_id').lean();
      if (!task) { res.status(404).json({ message: 'Task not found in that project' }); return; }
    }

    const actor = currentActor(req);
    const running = await TimeLog.findOne({ memberId: actor.id, endedAt: null, isDeleted: false }).lean();
    if (running) {
      res.status(409).json({
        message: 'You already have a timer running. Stop it first.',
        code: 'TIMER_ALREADY_RUNNING',
        running: { _id: running._id, projectId: running.projectId, taskId: running.taskId, startedAt: running.startedAt },
      });
      return;
    }

    const now = new Date();
    const log = await TimeLog.create({
      workspaceId,
      projectId: project._id,
      taskId: taskId ?? null,
      memberId: actor.id,
      memberModel: actor.model,
      dateKey: istDateKey(now),
      startedAt: now,
      endedAt: null,
      durationMinutes: 0,
      description,
      billable: billable ?? project.billing?.billable ?? false,
      source: 'timer',
      // Same rule as a manual entry: no approval on this project → approved.
      status: project.settings?.requireTimeApproval ? 'draft' : 'approved',
    });

    res.status(201).json({ timeLog: log });
  } catch (err: any) {
    // The partial unique index is the real guard; this turns its duplicate-key
    // error into something the client can act on.
    if (err?.code === 11000) {
      res.status(409).json({ message: 'You already have a timer running.', code: 'TIMER_ALREADY_RUNNING' });
      return;
    }
    fail(res, err, '[timeLogs/startTimer]');
  }
}

export async function stopTimer(req: Request, res: Response): Promise<void> {
  try {
    const actor = currentActor(req);
    const log = await TimeLog.findOne({ memberId: actor.id, endedAt: null, isDeleted: false });
    if (!log) { res.status(404).json({ message: 'No timer is running' }); return; }

    const now = new Date();
    log.endedAt = now;
    log.durationMinutes = Math.max(1, Math.round((now.getTime() - log.startedAt.getTime()) / 60000));
    if (req.body?.description) log.description = req.body.description;
    await log.save();

    if (log.taskId) await recalcTaskLoggedHours(log.taskId);

    res.json({ timeLog: log, hours: Math.round((log.durationMinutes / 60) * 100) / 100 });
  } catch (err: any) {
    fail(res, err, '[timeLogs/stopTimer]');
  }
}

export async function activeTimer(req: Request, res: Response): Promise<void> {
  try {
    const actor = currentActor(req);
    const log = await TimeLog.findOne({ memberId: actor.id, endedAt: null, isDeleted: false }).lean();
    if (!log) { res.json({ timer: null }); return; }

    const [project, task] = await Promise.all([
      Project.findById(log.projectId).select('name key').lean(),
      log.taskId ? Task.findById(log.taskId).select('key title').lean() : null,
    ]);

    res.json({
      timer: {
        ...log,
        elapsedMinutes: Math.round((Date.now() - new Date(log.startedAt).getTime()) / 60000),
        project, task,
      },
    });
  } catch (err: any) {
    fail(res, err, '[timeLogs/activeTimer]');
  }
}

// ─── LIST / UPDATE / DELETE ─────────────────────────────────────────────────

async function buildTimeLogFilter(req: Request, workspaceId: string): Promise<Record<string, any>> {
  const q = req.query as Record<string, any>;
  const filter: Record<string, any> = { workspaceId, isDeleted: false };

  const projectIds = csv(q.projectIds) || (q.projectId ? [String(q.projectId)] : null);
  if (projectIds) filter.projectId = { $in: projectIds };
  if (q.taskId) filter.taskId = q.taskId;

  const members = csv(q.memberId);
  if (members) filter.memberId = { $in: members.map((m) => (m === 'me' ? String((req as any).userId) : m)) };

  // Filters on dateKey, not createdAt — so a backdated entry lands in the
  // right week.
  if (q.from || q.to) {
    filter.dateKey = {};
    if (q.from) filter.dateKey.$gte = String(q.from);
    if (q.to)   filter.dateKey.$lte = String(q.to);
  }

  const status = csv(q.status);
  if (status) {
    const bad = status.filter((s) => !TIMELOG_STATUSES.includes(s as any));
    if (bad.length) throw Object.assign(new Error(`Invalid status: ${bad.join(', ')}`), { statusCode: 400 });
    filter.status = { $in: status };
  }

  if (q.billable === 'true')  filter.billable = true;
  if (q.billable === 'false') filter.billable = false;
  if (q.source) filter.source = q.source;

  if (q.minDuration) filter.durationMinutes = { ...(filter.durationMinutes || {}), $gte: Number(q.minDuration) };
  if (q.maxDuration) filter.durationMinutes = { ...(filter.durationMinutes || {}), $lte: Number(q.maxDuration) };

  // Client filter joins via project.
  if (q.clientId) {
    const projects = await Project.find({ workspaceId, clientId: q.clientId, isDeleted: false }).select('_id').lean();
    filter.projectId = { $in: projects.map((p) => p._id) };
  }

  return filter;
}

export async function listTimeLogs(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const filter = await buildTimeLogFilter(req, workspaceId);

    // By default a member sees their own time. Asking for someone else's
    // returns only what they may read: their own, or entries submitted to
    // them for approval. The owner and Admins read everyone's — so with no
    // memberId they get everyone's, not just their own. (Admins are
    // accountType 'member' too; checking that alone narrowed an Admin's
    // "everyone" report and export to their own entries.)
    if (!req.query.memberId && !(await isOwnerOrAdmin(req))) {
      filter.memberId = (req as any).userId;
    }
    const readScope = await timeLogReadScope(req);
    if (readScope) (filter.$and ||= []).push(readScope);

    const groupBy = req.query.groupBy ? String(req.query.groupBy) : null;
    if (groupBy) {
      const GROUPS: Record<string, string> = { day: '$dateKey', member: '$memberId', project: '$projectId', task: '$taskId' };
      if (!GROUPS[groupBy]) { res.status(400).json({ message: 'groupBy must be one of: day, member, project, task' }); return; }
      // Cast first: aggregate() doesn't cast, and these ids are request
      // strings — uncast, the grouping matched nothing and came back empty.
      const rows = await TimeLog.aggregate([
        { $match: castFilter(TimeLog, filter) },
        { $group: { _id: GROUPS[groupBy], minutes: { $sum: '$durationMinutes' }, entries: { $sum: 1 },
                    billableMinutes: { $sum: { $cond: ['$billable', '$durationMinutes', 0] } } } },
        { $sort: { minutes: -1 } },
      ]);
      res.json({
        groupBy,
        groups: rows.map((r) => ({
          key: r._id,
          hours: Math.round((r.minutes / 60) * 100) / 100,
          billableHours: Math.round((r.billableMinutes / 60) * 100) / 100,
          entries: r.entries,
        })),
      });
      return;
    }

    const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10)  || 1);
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));

    const [rows, total, totals] = await Promise.all([
      TimeLog.find(filter).sort({ dateKey: -1, startedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      TimeLog.countDocuments(filter),
      TimeLog.aggregate([
        { $match: castFilter(TimeLog, filter) },   // uncast, the totals read 0
        { $group: { _id: null, minutes: { $sum: '$durationMinutes' }, billable: { $sum: { $cond: ['$billable', '$durationMinutes', 0] } } } },
      ]),
    ]);

    res.json({
      timeLogs: rows,
      total, page, limit, pages: Math.ceil(total / limit) || 1,
      totalHours: Math.round(((totals[0]?.minutes ?? 0) / 60) * 100) / 100,
      billableHours: Math.round(((totals[0]?.billable ?? 0) / 60) * 100) / 100,
    });
  } catch (err: any) {
    if (err?.statusCode === 400) { res.status(400).json({ message: err.message }); return; }
    fail(res, err, '[timeLogs/list]');
  }
}

export async function updateTimeLog(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const actor = currentActor(req);
    const log = await TimeLog.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!log) { res.status(404).json({ message: 'Time entry not found' }); return; }

    if (String(log.memberId) !== String(actor.id)) {
      res.status(403).json({ message: 'You can only edit your own time entries' }); return;
    }
    // Approved time is a financial record — editing it after sign-off would
    // silently change what was billed. On a project without approval, entries
    // are approved automatically (no reviewer ever signed them): those stay
    // editable by their owner, or a typo would be permanent.
    const signedOff = log.status === 'approved' && !!log.reviewedAt;
    if (log.status === 'submitted' || signedOff) {
      res.status(422).json({
        message: `This entry is ${log.status} and can no longer be edited. Ask your approver to reject it first.`,
        code: 'TIMELOG_LOCKED',
      });
      return;
    }

    const { minutes, hours, description, billable, date } = req.body ?? {};
    if (minutes != null || hours != null) {
      const d = minutes != null ? Number(minutes) : Math.round(Number(hours) * 60);
      if (!Number.isFinite(d) || d <= 0 || d > 24 * 60) {
        res.status(400).json({ message: 'Duration must be between 1 minute and 24 hours' }); return;
      }
      log.durationMinutes = d;
      log.endedAt = new Date(log.startedAt.getTime() + d * 60000);
    }
    if (description !== undefined) log.description = description;
    if (billable !== undefined)    log.billable = !!billable;
    if (date) {
      const when = new Date(String(date));
      log.startedAt = when;
      log.dateKey = istDateKey(when);
      log.endedAt = new Date(when.getTime() + log.durationMinutes * 60000);
    }

    await log.save();
    if (log.taskId) await recalcTaskLoggedHours(log.taskId);

    res.json({ timeLog: log });
  } catch (err: any) {
    fail(res, err, '[timeLogs/update]');
  }
}

export async function deleteTimeLog(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const actor = currentActor(req);
    const log = await TimeLog.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!log) { res.status(404).json({ message: 'Time entry not found' }); return; }

    if (String(log.memberId) !== String(actor.id) && (req as any).accountType === 'member') {
      res.status(403).json({ message: 'You can only delete your own time entries' }); return;
    }
    if (log.status === 'approved' && log.reviewedAt) {
      res.status(422).json({ message: 'Approved time cannot be deleted', code: 'TIMELOG_LOCKED' }); return;
    }

    log.isDeleted = true;
    log.deletedAt = new Date();
    await log.save();
    if (log.taskId) await recalcTaskLoggedHours(log.taskId);

    res.json({ message: 'Time entry deleted' });
  } catch (err: any) {
    fail(res, err, '[timeLogs/delete]');
  }
}

// ─── TIMESHEET ──────────────────────────────────────────────────────────────

/** The week grid, pre-shaped: rows = project/task, columns = days. */
export async function getTimesheet(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { from, to } = req.query;
    if (!from || !to) { res.status(400).json({ message: 'from and to are required (YYYY-MM-DD)' }); return; }

    const memberId = req.query.memberId && req.query.memberId !== 'me'
      ? String(req.query.memberId)
      : String((req as any).userId);

    if (memberId !== String((req as any).userId) && (req as any).accountType === 'member') {
      // A member viewing someone else's timesheet is an approver action; the
      // route gates it, but narrow here too rather than trusting one layer.
      const isReviewer = await TimeLog.exists({ workspaceId, memberId, reviewerId: (req as any).userId });
      if (!isReviewer) { res.status(403).json({ message: 'You can only view your own timesheet' }); return; }
    }

    const logs = await TimeLog.find({
      workspaceId, memberId, isDeleted: false,
      dateKey: { $gte: String(from), $lte: String(to) },
    }).lean();

    const projectIds = [...new Set(logs.map((l) => String(l.projectId)))];
    const taskIds = [...new Set(logs.filter((l) => l.taskId).map((l) => String(l.taskId)))];
    const [projects, tasks] = await Promise.all([
      Project.find({ _id: { $in: projectIds } }).select('name key').lean(),
      Task.find({ _id: { $in: taskIds } }).select('key title').lean(),
    ]);
    const projectById = new Map(projects.map((p) => [String(p._id), p]));
    const taskById = new Map(tasks.map((t) => [String(t._id), t]));

    // Days in the window, so the grid has a column even for empty days.
    const days: string[] = [];
    const cursor = new Date(`${from}T00:00:00.000Z`);
    const end = new Date(`${to}T00:00:00.000Z`);
    while (cursor <= end) { days.push(cursor.toISOString().slice(0, 10)); cursor.setUTCDate(cursor.getUTCDate() + 1); }

    const rowMap = new Map<string, any>();
    for (const l of logs) {
      const rowKey = `${l.projectId}:${l.taskId ?? 'general'}`;
      if (!rowMap.has(rowKey)) {
        rowMap.set(rowKey, {
          projectId: l.projectId,
          project: projectById.get(String(l.projectId)) || null,
          taskId: l.taskId,
          task: l.taskId ? taskById.get(String(l.taskId)) || null : null,
          billable: l.billable,
          cells: Object.fromEntries(days.map((d) => [d, 0])),
          statuses: new Set<string>(),
          total: 0,
        });
      }
      const row = rowMap.get(rowKey);
      row.cells[l.dateKey] = (row.cells[l.dateKey] || 0) + l.durationMinutes;
      row.total += l.durationMinutes;
      row.statuses.add(l.status);
    }

    const rows = [...rowMap.values()].map((r) => ({
      ...r,
      statuses: [...r.statuses],
      cellsHours: Object.fromEntries(Object.entries(r.cells).map(([d, m]) => [d, Math.round(((m as number) / 60) * 100) / 100])),
      totalHours: Math.round((r.total / 60) * 100) / 100,
    }));

    const dayTotals = Object.fromEntries(days.map((d) => [
      d, Math.round((rows.reduce((s, r) => s + (r.cells[d] || 0), 0) / 60) * 100) / 100,
    ]));

    res.json({
      from, to, days, rows, dayTotals,
      totalHours: Math.round((rows.reduce((s, r) => s + r.total, 0) / 60) * 100) / 100,
      submittable: rows.some((r) => r.statuses.includes('draft') || r.statuses.includes('rejected')),
    });
  } catch (err: any) {
    fail(res, err, '[timeLogs/timesheet]');
  }
}

// ─── SUBMIT / APPROVE ───────────────────────────────────────────────────────

export async function submitTimesheet(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { from, to, weekStart } = req.body ?? {};
    const rangeFrom = String(from || weekStart || '');
    if (!rangeFrom) { res.status(400).json({ message: 'from (or weekStart) is required' }); return; }

    // Default to a 7-day week from the start date.
    const rangeTo = to ? String(to) : new Date(new Date(`${rangeFrom}T00:00:00.000Z`).getTime() + 6 * 86400000).toISOString().slice(0, 10);

    const actor = currentActor(req);
    const running = await TimeLog.findOne({ memberId: actor.id, endedAt: null, isDeleted: false }).lean();
    if (running) {
      res.status(422).json({ message: 'Stop your running timer before submitting', code: 'TIMER_RUNNING' }); return;
    }

    const reviewer = await resolveReviewer(workspaceId, actor.id, actor.model);

    const result = await TimeLog.updateMany(
      {
        workspaceId, memberId: actor.id, isDeleted: false,
        dateKey: { $gte: rangeFrom, $lte: rangeTo },
        status: { $in: ['draft', 'rejected'] },
      },
      {
        status: 'submitted',
        submittedAt: new Date(),
        // Stamped at SUBMIT time, not at creation: a draft entry sitting in a
        // timesheet for four days shouldn't carry a stale approver.
        reviewerId: reviewer.id,
        reviewerModel: reviewer.model,
        reviewNote: null,
        reviewedAt: null,
      },
    );

    if (!result.modifiedCount) {
      res.status(422).json({ message: 'Nothing to submit in that range' }); return;
    }

    const actorName = await resolveActorName(actor.id, actor.model);
    await createActivityNotification({
      workspaceId,
      actorId: String(actor.id),
      baseRecipientIds: [String(reviewer.id)],
      module: 'project',
      entityId: String(actor.id),
      event: 'timesheet_submitted',
      title: 'Timesheet submitted',
      message: `${actorName} submitted a timesheet for ${rangeFrom} – ${rangeTo}`,
      link: `/dashboard/timesheet/approvals`,
    });

    res.json({ submitted: result.modifiedCount, from: rangeFrom, to: rangeTo, reviewerId: reviewer.id });
  } catch (err: any) {
    fail(res, err, '[timeLogs/submit]');
  }
}

export async function pendingTimesheets(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const reviewerId = (req as any).userId;
    // The owner and Admins approve everyone's time; anyone else only what is stamped to them.
    const seesAll = await isOwnerOrAdmin(req);

    // Per member per DAY from the database, folded into Monday–Sunday weeks
    // here. Grouping on the first 7 characters of dateKey ("2026-09") grouped
    // by MONTH: one "Approve week" card approved a whole month, and a week
    // crossing a month end split in two.
    const days = await TimeLog.aggregate([
      { $match: {
        workspaceId: new mongoose.Types.ObjectId(String(workspaceId)),
        ...(seesAll ? {} : { reviewerId: new mongoose.Types.ObjectId(String(reviewerId)) }),
        status: 'submitted', isDeleted: false,
      } },
      { $group: {
        _id: { memberId: '$memberId', dateKey: '$dateKey' },
        minutes: { $sum: '$durationMinutes' },
        entries: { $sum: 1 },
        submittedAt: { $max: '$submittedAt' },
      } },
    ]);
    const weeks = new Map<string, any>();
    for (const d of days) {
      const weekStart = weekStartOfDateKey(d._id.dateKey);
      const key = `${d._id.memberId}|${weekStart}`;
      const w = weeks.get(key) || {
        memberId: d._id.memberId, weekStart, minutes: 0, entries: 0,
        firstDate: d._id.dateKey, lastDate: d._id.dateKey, submittedAt: null as Date | null,
      };
      w.minutes += d.minutes;
      w.entries += d.entries;
      if (d._id.dateKey < w.firstDate) w.firstDate = d._id.dateKey;
      if (d._id.dateKey > w.lastDate) w.lastDate = d._id.dateKey;
      if (d.submittedAt && (!w.submittedAt || d.submittedAt > w.submittedAt)) w.submittedAt = d.submittedAt;
      weeks.set(key, w);
    }
    const rows = [...weeks.values()].sort((a, b) =>
      new Date(b.submittedAt ?? 0).getTime() - new Date(a.submittedAt ?? 0).getTime() || (a.weekStart < b.weekStart ? -1 : 1));

    const memberIds = rows.map((r) => r.memberId);
    const [members, users] = await Promise.all([
      TeamMember.find({ _id: { $in: memberIds } }).select('name email').lean(),
      User.find({ _id: { $in: memberIds } }).select('name email').lean(),
    ]);
    const byId = new Map<string, any>();
    for (const m of members) byId.set(String(m._id), m);
    for (const u of users)   byId.set(String(u._id), u);

    res.json({
      pending: rows.map((r) => ({
        memberId: r.memberId,
        member: byId.get(String(r.memberId)) || null,
        // The whole Monday–Sunday week, so "Approve week" covers exactly it.
        from: r.weekStart, to: addDaysToDateKey(r.weekStart, 6),
        firstDate: r.firstDate, lastDate: r.lastDate,
        hours: Math.round((r.minutes / 60) * 100) / 100,
        entries: r.entries,
        submittedAt: r.submittedAt,
      })),
    });
  } catch (err: any) {
    fail(res, err, '[timeLogs/pending]');
  }
}

async function reviewEntries(req: Request, res: Response, decision: 'approved' | 'rejected'): Promise<void> {
  const workspaceId = (req as any).workspaceId;
  const reviewerId = (req as any).userId;
  const { reviewNote } = req.body ?? {};

  if (decision === 'rejected' && !reviewNote) {
    // A rejection with no reason just generates a support conversation.
    res.status(400).json({ message: 'reviewNote is required when rejecting' });
    return;
  }

  const filter: Record<string, any> = { workspaceId, status: 'submitted', isDeleted: false };
  if (req.params.id) filter._id = req.params.id;
  else {
    const { memberId, from, to } = req.body ?? {};
    if (!memberId || !from) { res.status(400).json({ message: 'memberId and from are required for a bulk review' }); return; }
    filter.memberId = memberId;
    filter.dateKey = { $gte: String(from), $lte: String(to || from) };
  }

  // Only the stamped reviewer, the workspace owner or an Admin may decide.
  if (!(await isOwnerOrAdmin(req))) filter.reviewerId = reviewerId;

  const targets = await TimeLog.find(filter).select('_id memberId taskId').lean();
  if (!targets.length) { res.status(404).json({ message: 'Nothing pending your review in that selection' }); return; }

  // Self-approval is rejected at the API layer as well as avoided in reviewer
  // resolution.
  const selfOwned = targets.filter((t) => String(t.memberId) === String(reviewerId));
  if (selfOwned.length && (req as any).accountType === 'member') {
    res.status(422).json({ message: 'You cannot approve your own time entries', code: 'SELF_APPROVAL' });
    return;
  }

  await TimeLog.updateMany(
    { _id: { $in: targets.map((t) => t._id) } },
    { status: decision, reviewNote: reviewNote ?? null, reviewedAt: new Date() },
  );

  const actor = currentActor(req);
  const actorName = await resolveActorName(actor.id, actor.model);
  const memberIds = [...new Set(targets.map((t) => String(t.memberId)))];
  await createActivityNotification({
    workspaceId,
    actorId: String(reviewerId),
    baseRecipientIds: memberIds,
    module: 'project',
    entityId: String(memberIds[0]),
    event: `timesheet_${decision}`,
    title: `Timesheet ${decision}`,
    message: decision === 'approved'
      ? `${actorName} approved your time entries`
      : `${actorName} rejected your time entries: ${reviewNote}`,
    link: `/dashboard/timesheet`,
  });

  res.json({ [decision]: targets.length, reviewNote: reviewNote ?? null });
}

export const approveTimeLogs = (req: Request, res: Response) =>
  reviewEntries(req, res, 'approved').catch((e) => fail(res, e, '[timeLogs/approve]'));

export const rejectTimeLogs = (req: Request, res: Response) =>
  reviewEntries(req, res, 'rejected').catch((e) => fail(res, e, '[timeLogs/reject]'));

// ─── UTILISATION ────────────────────────────────────────────────────────────

/**
 * The one report where time tracking and Attendance meet: logged hours against
 * hours actually attended. Everywhere else they stay deliberately separate.
 */
export async function utilisationReport(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { from, to } = req.query;
    if (!from || !to) { res.status(400).json({ message: 'from and to are required (YYYY-MM-DD)' }); return; }

    const match: Record<string, any> = {
      workspaceId: new mongoose.Types.ObjectId(String(workspaceId)),
      isDeleted: false,
      // Time a reviewer sent back isn't counted as worked until it's fixed and resubmitted.
      status: { $ne: 'rejected' },
      dateKey: { $gte: String(from), $lte: String(to) },
    };
    if (req.query.memberId) match.memberId = new mongoose.Types.ObjectId(String(req.query.memberId));

    const logged = await TimeLog.aggregate([
      { $match: match },
      { $group: { _id: '$memberId', minutes: { $sum: '$durationMinutes' }, billable: { $sum: { $cond: ['$billable', '$durationMinutes', 0] } } } },
    ]);

    const memberIds = logged.map((l) => l._id);
    // Time is logged by team members AND by the workspace owner (a User), so look both up.
    const [members, owners] = await Promise.all([
      TeamMember.find({ _id: { $in: memberIds } }).select('name').lean(),
      User.find({ _id: { $in: memberIds } }).select('name').lean(),
    ]);
    const nameById = new Map<string, string>([
      ...owners.map((u): [string, string] => [String(u._id), u.name]),
      ...members.map((m): [string, string] => [String(m._id), m.name]),
    ]);

    const rows = await Promise.all(logged.map(async (l) => {
      let attendedHours: number | null = null;
      try {
        // Attendance keys on teamMemberId and stores hoursWorked (set at
        // checkout) — not the same field names as TimeLog, so no shared shape
        // is assumed here.
        const att = await Attendance.aggregate([
          { $match: {
            teamMemberId: l._id,
            workspaceId: new mongoose.Types.ObjectId(String(workspaceId)),
            date: { $gte: startOfISTDay(new Date(String(from))), $lte: endOfISTDay(new Date(String(to))) },
          } },
          { $group: { _id: null, hours: { $sum: { $ifNull: ['$hoursWorked', 0] } } } },
        ]);
        attendedHours = Math.round((att[0]?.hours ?? 0) * 10) / 10;
      } catch {
        attendedHours = null;
      }

      const loggedHours = Math.round((l.minutes / 60) * 10) / 10;
      return {
        memberId: l._id,
        name: nameById.get(String(l._id)) || 'Unknown',
        loggedHours,
        billableHours: Math.round((l.billable / 60) * 10) / 10,
        attendedHours,
        utilisationPct: attendedHours ? Math.round((loggedHours / attendedHours) * 100) : null,
        billablePct: loggedHours ? Math.round((l.billable / 60 / loggedHours) * 100) : 0,
      };
    }));

    res.json({
      from, to,
      rows: rows.sort((a, b) => b.loggedHours - a.loggedHours),
      note: rows.some((r) => r.attendedHours === null)
        ? 'Attendance data was unavailable for some members — utilisation is null rather than guessed for those rows.'
        : undefined,
    });
  } catch (err: any) {
    fail(res, err, '[timeLogs/utilisation]');
  }
}

// ─── ADMIN: EVERYONE'S TIME ─────────────────────────────────────────────────

/**
 * GET /api/time-logs/team - owner and Admins only (the route enforces it).
 *
 * Every person's entries with names filled in, newest first, plus a total per
 * person. A timer that is still running is included with its elapsed time so
 * far, so the screen shows who is on what right now.
 *
 * Filters: from, to (YYYY-MM-DD), memberId (comma list), projectId, taskId, page, limit.
 */
export async function teamTimeLogs(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const filter = await buildTimeLogFilter(req, workspaceId);

    const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
    const now = Date.now();
    const elapsed = (l: any) => (l.endedAt ? l.durationMinutes : Math.max(0, Math.round((now - new Date(l.startedAt).getTime()) / 60000)));

    const [rows, total, perMember, runningRows] = await Promise.all([
      TimeLog.find(filter).sort({ startedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      TimeLog.countDocuments(filter),
      TimeLog.aggregate([
        { $match: castFilter(TimeLog, filter) },
        { $group: { _id: '$memberId', model: { $first: '$memberModel' }, minutes: { $sum: '$durationMinutes' }, entries: { $sum: 1 } } },
      ]),
      TimeLog.find({ ...filter, endedAt: null }).select('memberId startedAt').lean(),
    ]);

    // A running entry has no duration stored yet - add what it has so far to its person's total.
    const runningByMember = new Map<string, number>();
    for (const r of runningRows) {
      runningByMember.set(String(r.memberId), (runningByMember.get(String(r.memberId)) || 0) + elapsed(r));
    }

    const memberIds = new Set<string>([...rows.map((r) => String(r.memberId)), ...perMember.map((m) => String(m._id))]);
    const projectIds = [...new Set(rows.map((r) => String(r.projectId)))];
    const taskIds = [...new Set(rows.filter((r) => r.taskId).map((r) => String(r.taskId)))];
    const [users, members, projects, tasks] = await Promise.all([
      User.find({ _id: { $in: [...memberIds] } }).select('name email').lean(),
      TeamMember.find({ _id: { $in: [...memberIds] } }).select('name email').lean(),
      Project.find({ _id: { $in: projectIds } }).select('name key').lean(),
      Task.find({ _id: { $in: taskIds } }).select('key title').lean(),
    ]);
    const person = new Map<string, any>();
    for (const u of users)   person.set(String(u._id), { _id: u._id, name: u.name, email: u.email });
    for (const m of members) person.set(String(m._id), { _id: m._id, name: m.name, email: m.email });
    const projectBy = new Map(projects.map((p) => [String(p._id), p]));
    const taskBy = new Map(tasks.map((t) => [String(t._id), t]));

    const byMember = perMember
      .map((m) => {
        const minutes = m.minutes + (runningByMember.get(String(m._id)) || 0);
        return { member: person.get(String(m._id)) || { _id: m._id, name: 'Unknown' }, minutes, hours: Math.round((minutes / 60) * 100) / 100, entries: m.entries };
      })
      .sort((a, b) => b.minutes - a.minutes);
    const totalMinutes = byMember.reduce((n, m) => n + m.minutes, 0);

    res.json({
      entries: rows.map((l) => ({
        _id: l._id,
        member: person.get(String(l.memberId)) || { _id: l.memberId, name: 'Unknown' },
        project: projectBy.get(String(l.projectId)) || null,
        task: l.taskId ? taskBy.get(String(l.taskId)) || null : null,
        dateKey: l.dateKey,
        startedAt: l.startedAt,
        endedAt: l.endedAt ?? null,
        running: !l.endedAt,
        minutes: elapsed(l),
        source: l.source,
        status: l.status,                 // draft (running) | submitted (awaiting approval) | approved | rejected
        reviewNote: l.reviewNote ?? null,
      })),
      byMember,
      totalMinutes,
      totalHours: Math.round((totalMinutes / 60) * 100) / 100,
      total, page, limit, pages: Math.ceil(total / limit) || 1,
    });
  } catch (err: any) {
    if (err?.statusCode === 400) { res.status(400).json({ message: err.message }); return; }
    fail(res, err, '[timeLogs/team]');
  }
}
