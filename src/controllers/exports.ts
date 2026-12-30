import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Task from '../models/Task';
import TaskLink, { LINK_TYPES, LINK_INVERSE, LINK_LABEL, type LinkType } from '../models/TaskLink';
import Project from '../models/Project';
import TimeLog from '../models/TimeLog';
import Sprint from '../models/Sprint';
import Milestone from '../models/Milestone';
import FileAsset from '../models/FileAsset';
import Client from '../models/Client';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { sendErrorResponse } from '../utils/errorResponse';
import { getProjectAccessFilter, findVisibleProject, timeLogReadScope, isOwnerOrAdmin } from '../utils/projectVisibility';
import { buildTaskFilter, FilterError, parseSort, validateTaskFilterValues, findTasksSorted } from '../services/taskFilters';
import { isExportEnabled } from '../utils/quotas';
import {
  beginCsv, formatDate, formatDateOnly, joinList, numberCell, timestampedFilename, EXPORT_ROW_CAP,
} from '../utils/csv';

/**
 * Exports.
 *
 * The rule that keeps them honest: export and list share ONE filter parser
 * (`buildTaskFilter`). Every filter works identically on both, and a filter
 * added later works on both for free. A second implementation inside this
 * file would drift within a month and produce a CSV that doesn't match what
 * the user was looking at when they clicked Export — the single most common
 * complaint about export features anywhere.
 *
 * Exports also run through the SAME getProjectAccessFilter, so an export can
 * never reveal a row the list would have hidden.
 */

function fail(res: Response, err: any, tag: string): void {
  if (res.headersSent) { res.end(); return; }
  if (err instanceof FilterError) { res.status(400).json({ message: err.message }); return; }
  sendErrorResponse(res, err, tag);
}

/** Export is blocked on Free. A disabled button in the UI is an affordance, not access control. */
async function ensureExportAllowed(req: Request, res: Response): Promise<boolean> {
  const workspaceId = (req as any).workspaceId;
  if (!(await isExportEnabled(workspaceId))) {
    res.status(403).json({
      message: 'Export is not included in your plan.',
      code: 'EXPORT_UNAVAILABLE',
    });
    return false;
  }
  return true;
}

/** Audit every export — useful for support ("which filters did you use?") and necessary for a departing-employee investigation. */
function auditExport(req: Request, kind: string, rowCount: number): void {
  console.log('[export]', JSON.stringify({
    kind,
    userId: String((req as any).userId),
    workspaceId: String((req as any).workspaceId),
    filters: req.query,
    rowCount,
    at: new Date().toISOString(),
  }));
}

function delimiterOf(req: Request): string {
  const raw = String(req.query.delimiter ?? ',');
  if (raw === '\\t' || raw === 'tab') return '\t';
  return raw.slice(0, 1) || ',';
}

// ─── TASKS ──────────────────────────────────────────────────────────────────

const TASK_COLUMNS: Record<string, { header: string; get: (t: any, ctx: any) => any }> = {
  key:             { header: 'Key',              get: (t) => t.key },
  title:           { header: 'Title',            get: (t) => t.title },
  type:            { header: 'Type',             get: (t) => t.type },
  status:          { header: 'Status',           get: (t, c) => c.statusLabel.get(t.status) || t.status },
  statusCategory:  { header: 'Status Category',  get: (t) => t.statusCategory },
  priority:        { header: 'Priority',         get: (t) => t.priority },
  project:         { header: 'Project',          get: (t, c) => c.project?.name },
  assignee:        { header: 'Assignee',         get: (t, c) => c.names.get(String(t.assigneeId)) },
  reporter:        { header: 'Reporter',         get: (t, c) => c.names.get(String(t.reporterId)) },
  sprint:          { header: 'Sprint',           get: (t, c) => c.sprints.get(String(t.sprintId)) },
  milestone:       { header: 'Milestone',        get: (t, c) => c.milestones.get(String(t.milestoneId)) },
  // The EPIC above the task — its parent for a story, its grandparent for a
  // subtask. (It used to print the direct parent, so a subtask's "Epic" was
  // its story.)
  epicKey:         { header: 'Epic',             get: (t, c) => c.epicKeys.get(String(t.parentTaskId)) },
  parentTaskKey:   { header: 'Parent',           get: (t, c) => c.parentKeys.get(String(t.parentTaskId)) },
  storyPoints:     { header: 'Story Points',     get: (t) => numberCell(t.storyPoints) },
  estimateHours:   { header: 'Estimate (h)',     get: (t) => numberCell(t.estimateHours) },
  remainingEstimate: { header: 'Remaining (h)',  get: (t) => numberCell(t.remainingEstimate) },
  loggedHours:     { header: 'Logged (h)',       get: (t) => numberCell(t.loggedHours) },
  // Calendar days: printed as the day, never with a meaningless clock time.
  startDate:       { header: 'Start Date',       get: (t, c) => formatDateOnly(t.startDate, c.dateFormat) },
  dueDate:         { header: 'Due Date',         get: (t, c) => formatDateOnly(t.dueDate, c.dateFormat) },
  completedAt:     { header: 'Completed At',     get: (t, c) => formatDate(t.completedAt, c.dateFormat) },
  labels:          { header: 'Labels',           get: (t) => joinList(t.labels) },
  isBlocked:       { header: 'Blocked',          get: (t) => (t.isBlocked ? 'Yes' : 'No') },
  blockedReason:   { header: 'Blocked Reason',   get: (t) => t.blockedReason },
  subtaskCount:    { header: 'Subtasks',         get: (t) => numberCell(t.subtaskCount) },
  checklistProgress: { header: 'Checklist',      get: (t) => (t.checklist?.length ? `${t.checklist.filter((c: any) => c.done).length}/${t.checklist.length}` : '') },
  commentCount:    { header: 'Comments',         get: (t) => numberCell(t.commentCount) },
  attachmentCount: { header: 'Attachments',      get: (t) => numberCell(t.attachmentCount) },
  description:     { header: 'Description',      get: (t) => t.description },
  relatedRecords:  { header: 'Related Records',  get: (t) => joinList((t.relatedRecords || []).map((r: any) => `${r.module}:${r.entityId}`)) },
  createdAt:       { header: 'Created At',       get: (t, c) => formatDate(t.createdAt, c.dateFormat) },
  updatedAt:       { header: 'Updated At',       get: (t, c) => formatDate(t.updatedAt, c.dateFormat) },
  // Link columns: one CSV row is one task, so links flatten into per-type
  // columns holding "; "-joined keys.
  linkBlocks:      { header: 'Blocks',           get: (t, c) => joinList(c.links.get(String(t._id))?.blocks) },
  linkBlockedBy:   { header: 'Blocked By',       get: (t, c) => joinList(c.links.get(String(t._id))?.blocked_by) },
  linkRelatesTo:   { header: 'Relates To',       get: (t, c) => joinList(c.links.get(String(t._id))?.relates_to) },
  linkDuplicates:  { header: 'Duplicates',       get: (t, c) => joinList(c.links.get(String(t._id))?.duplicates) },
};

const TASK_DEFAULT_COLUMNS = [
  'key', 'title', 'type', 'status', 'statusCategory', 'priority', 'project',
  'assignee', 'reporter', 'sprint', 'milestone', 'storyPoints', 'estimateHours',
  'loggedHours', 'startDate', 'dueDate', 'completedAt', 'labels', 'isBlocked',
  'blockedReason', 'parentTaskKey', 'commentCount', 'attachmentCount',
  'createdAt', 'updatedAt',
];

export async function exportTasks(req: Request, res: Response): Promise<void> {
  try {
    if (!(await ensureExportAllowed(req, res))) return;
    const workspaceId = (req as any).workspaceId;

    if (!req.query.projectId) {
      res.status(400).json({ message: 'projectId is required — an export is always scoped to one project, which also bounds its size' });
      return;
    }
    validateTaskFilterValues(req);

    const project = await findVisibleProject(req, workspaceId, String(req.query.projectId));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    // The same parser the list endpoint uses. This is the whole promise.
    const filter = await buildTaskFilter(req, workspaceId);

    const total = await Task.countDocuments(filter);
    if (total > EXPORT_ROW_CAP) {
      res.status(413).json({
        message: `That selection has ${total.toLocaleString()} rows, over the ${EXPORT_ROW_CAP.toLocaleString()} export limit. Narrow the filters and try again.`,
        matched: total, limit: EXPORT_ROW_CAP,
      });
      return;
    }

    const requested = req.query.columns
      ? String(req.query.columns).split(',').map((c) => c.trim()).filter((c) => TASK_COLUMNS[c])
      : TASK_DEFAULT_COLUMNS;
    const columns = requested.length ? requested : TASK_DEFAULT_COLUMNS;

    // page/limit/groupBy are ignored — an export is the whole filtered set.
    // sort IS honoured, so row order matches the screen.
    const sort = parseSort(String(req.query.sort || 'order'), { order: 1 });
    const rows = await findTasksSorted(filter, sort, 0, EXPORT_ROW_CAP); // priority sorts by rank

    const ctx = await buildTaskExportContext(req, project, rows, columns);

    const write = beginCsv(res, {
      filename: String(req.query.filename || timestampedFilename(`tasks_${project.key}`)),
      headers: columns.map((c) => TASK_COLUMNS[c].header),
      delimiter: delimiterOf(req),
    });

    for (const t of rows) write(columns.map((c) => TASK_COLUMNS[c].get(t, ctx)));
    auditExport(req, 'tasks', rows.length);
    res.end();
  } catch (err: any) {
    fail(res, err, '[exports/tasks]');
  }
}

async function buildTaskExportContext(req: Request, project: any, rows: any[], columns: string[]) {
  const dateFormat = String(req.query.dateFormat || 'YYYY-MM-DD HH:mm');

  const userIds = new Set<string>();
  const memberIds = new Set<string>();
  for (const t of rows) {
    if (t.assigneeId) (t.assigneeModel === 'User' ? userIds : memberIds).add(String(t.assigneeId));
    if (t.reporterId) (t.reporterModel === 'User' ? userIds : memberIds).add(String(t.reporterId));
  }
  const [users, members, sprints, milestones, parents] = await Promise.all([
    User.find({ _id: { $in: [...userIds] } }).select('name').lean(),
    TeamMember.find({ _id: { $in: [...memberIds] } }).select('name').lean(),
    Sprint.find({ projectId: project._id }).select('name').lean(),
    Milestone.find({ projectId: project._id }).select('name').lean(),
    Task.find({ _id: { $in: rows.map((t) => t.parentTaskId).filter(Boolean) } }).select('key type parentTaskId').lean(),
  ]);

  const names = new Map<string, string>();
  for (const u of users)   names.set(String(u._id), u.name);
  for (const m of members) names.set(String(m._id), m.name);

  // parent id → the epic above it (the parent itself, or its parent).
  const grandIds = parents.filter((p: any) => p.type !== 'epic' && p.parentTaskId).map((p: any) => p.parentTaskId);
  const grands = grandIds.length ? await Task.find({ _id: { $in: grandIds } }).select('key type').lean() : [];
  const grandById = new Map(grands.map((g: any) => [String(g._id), g]));
  const epicKeys = new Map<string, string>();
  for (const p of parents as any[]) {
    if (p.type === 'epic') { epicKeys.set(String(p._id), p.key); continue; }
    const g: any = p.parentTaskId ? grandById.get(String(p.parentTaskId)) : null;
    if (g?.type === 'epic') epicKeys.set(String(p._id), g.key);
  }

  const links = new Map<string, Record<string, string[]>>();
  if (columns.some((c) => c.startsWith('link'))) {
    const ids = rows.map((t) => t._id);
    const all = await TaskLink.find({
      isDeleted: false,
      $or: [{ sourceTaskId: { $in: ids } }, { targetTaskId: { $in: ids } }],
    }).lean();

    const otherIds = [...all.map((l) => l.sourceTaskId), ...all.map((l) => l.targetTaskId)];
    const others = await Task.find({ _id: { $in: otherIds } }).select('key projectId').lean();
    const keyById = new Map(others.map((t) => [String(t._id), t.key]));

    // Restricted links (targets the exporter can't see) are OMITTED entirely
    // rather than exported as a stub — a CSV has no way to render "you can't
    // see this", and a bare key would leak more than the UI does.
    const visibleFilter = await getProjectAccessFilter(req, (req as any).workspaceId);
    const visibleProjects = await Project.find(visibleFilter).select('_id').lean();
    const visibleIds = new Set(visibleProjects.map((p) => String(p._id)));
    const projectOf = new Map(others.map((t) => [String(t._id), String(t.projectId)]));

    const add = (taskId: string, bucket: string, otherId: string) => {
      if (!visibleIds.has(projectOf.get(otherId) || '')) return;
      const entry = links.get(taskId) || {};
      (entry[bucket] ||= []).push(keyById.get(otherId) || '');
      links.set(taskId, entry);
    };

    for (const l of all) {
      const src = String(l.sourceTaskId);
      const tgt = String(l.targetTaskId);
      const type = l.type as LinkType;
      add(src, type, tgt);
      add(tgt, type === 'blocks' ? 'blocked_by' : type === 'duplicates' ? 'duplicated_by' : type, src);
    }
  }

  const statusLabel = new Map<string, string>(
    (project.taskStatuses || []).map((s: any) => [s.key, s.label]),
  );

  return {
    dateFormat,
    project,
    names,
    statusLabel,
    sprints: new Map(sprints.map((s) => [String(s._id), s.name])),
    milestones: new Map(milestones.map((m) => [String(m._id), m.name])),
    parentKeys: new Map(parents.map((p) => [String(p._id), p.key])),
    epicKeys,
    links,
  };
}

// ─── PROJECTS ───────────────────────────────────────────────────────────────

export async function exportProjects(req: Request, res: Response): Promise<void> {
  try {
    if (!(await ensureExportAllowed(req, res))) return;
    const workspaceId = (req as any).workspaceId;

    const filter = await getProjectAccessFilter(req, workspaceId);
    const archived = String(req.query.archived ?? 'false');
    if (archived === 'true') filter.isArchived = true;
    else if (archived !== 'all') filter.isArchived = false;
    if (req.query.status)   filter.status = { $in: String(req.query.status).split(',') };
    if (req.query.clientId) filter.clientId = req.query.clientId;

    const rows = await Project.find(filter).sort({ updatedAt: -1 }).limit(EXPORT_ROW_CAP).lean();

    const ownerIds = rows.map((p: any) => p.ownerId);
    const clientIds = rows.map((p: any) => p.clientId).filter(Boolean);
    const [users, members, clients] = await Promise.all([
      User.find({ _id: { $in: ownerIds } }).select('name').lean(),
      TeamMember.find({ _id: { $in: ownerIds } }).select('name').lean(),
      Client.find({ _id: { $in: clientIds } }).select('companyName').lean(),
    ]);
    const names = new Map<string, string>();
    for (const u of users)   names.set(String(u._id), u.name);
    for (const m of members) names.set(String(m._id), m.name);
    const clientById = new Map(clients.map((c) => [String(c._id), c.companyName]));

    const dateFormat = String(req.query.dateFormat || 'YYYY-MM-DD');
    const write = beginCsv(res, {
      filename: timestampedFilename('projects'),
      headers: ['Key', 'Name', 'Template', 'Status', 'Priority', 'Owner', 'Client', 'Members',
                'Start Date', 'Due Date', 'Progress %', 'Billable', 'Billing Model',
                'Estimated Hours', 'Archived', 'Created At'],
      delimiter: delimiterOf(req),
    });

    for (const p of rows as any[]) {
      write([
        p.key, p.name, p.template, p.status, p.priority,
        names.get(String(p.ownerId)) || '',
        p.clientId ? clientById.get(String(p.clientId)) || '' : '',
        (p.members || []).length,
        formatDateOnly(p.startDate, dateFormat),
        formatDateOnly(p.dueDate, dateFormat),
        numberCell(p.progress),
        p.billing?.billable ? 'Yes' : 'No',
        p.billing?.model || '',
        numberCell(p.billing?.estimatedHours),
        p.isArchived ? 'Yes' : 'No',
        formatDate(p.createdAt, dateFormat),
      ]);
    }

    auditExport(req, 'projects', rows.length);
    res.end();
  } catch (err: any) {
    fail(res, err, '[exports/projects]');
  }
}

// ─── TIME LOGS ──────────────────────────────────────────────────────────────

/**
 * The highest-value export: payroll, client billing, and the manual bridge to
 * invoicing until billable-hours → invoice exists.
 *
 * `from`/`to` are REQUIRED — the date range bounds this the way projectId
 * bounds the task export.
 */
export async function exportTimeLogs(req: Request, res: Response): Promise<void> {
  try {
    if (!(await ensureExportAllowed(req, res))) return;
    const workspaceId = (req as any).workspaceId;

    const { from, to } = req.query;
    if (!from || !to) {
      res.status(400).json({ message: 'from and to are required (YYYY-MM-DD) — a time export must be bounded by a date range' });
      return;
    }
    const spanDays = (new Date(String(to)).getTime() - new Date(String(from)).getTime()) / 86400000;
    if (spanDays > 366) { res.status(400).json({ message: 'The date range cannot exceed 12 months' }); return; }

    const filter: Record<string, any> = {
      workspaceId, isDeleted: false,
      dateKey: { $gte: String(from), $lte: String(to) },
    };
    if (req.query.projectId) filter.projectId = req.query.projectId;
    if (req.query.memberId)  filter.memberId = req.query.memberId === 'me' ? (req as any).userId : req.query.memberId;
    if (req.query.status)    filter.status = { $in: String(req.query.status).split(',') };
    if (req.query.billable === 'true')  filter.billable = true;
    if (req.query.billable === 'false') filter.billable = false;

    // By default a member exports their own time; anyone else's only where
    // they may read it (entries submitted to them). The owner and Admins
    // export everyone's unless they ask for one person — the same rule as the
    // time-log list.
    if (!req.query.memberId && !(await isOwnerOrAdmin(req))) filter.memberId = (req as any).userId;
    const readScope = await timeLogReadScope(req);
    if (readScope) (filter.$and ||= []).push(readScope);

    // Over the cap is a 413 naming the count, like the task export. Quietly
    // cutting the file at the cap produced an incomplete payroll export.
    const matched = await TimeLog.countDocuments(filter);
    if (matched > EXPORT_ROW_CAP) {
      res.status(413).json({
        message: `That range has ${matched.toLocaleString()} entries, over the ${EXPORT_ROW_CAP.toLocaleString()} export limit. Narrow the dates or filters and try again.`,
        matched, limit: EXPORT_ROW_CAP,
      });
      return;
    }

    const rows = await TimeLog.find(filter).sort({ dateKey: 1, startedAt: 1 }).lean();

    const projectIds = [...new Set(rows.map((r) => String(r.projectId)))];
    const taskIds = [...new Set(rows.filter((r) => r.taskId).map((r) => String(r.taskId)))];
    const memberIds = [...new Set(rows.map((r) => String(r.memberId)))];
    const reviewerIds = [...new Set(rows.filter((r) => r.reviewerId).map((r) => String(r.reviewerId)))];

    const [projects, tasks, members, users] = await Promise.all([
      Project.find({ _id: { $in: projectIds } }).select('name key clientId').lean(),
      Task.find({ _id: { $in: taskIds } }).select('key title').lean(),
      TeamMember.find({ _id: { $in: [...memberIds, ...reviewerIds] } }).select('name').lean(),
      User.find({ _id: { $in: [...memberIds, ...reviewerIds] } }).select('name').lean(),
    ]);
    const clients = await Client.find({ _id: { $in: projects.map((p: any) => p.clientId).filter(Boolean) } }).select('companyName').lean();

    const projectById = new Map(projects.map((p) => [String(p._id), p]));
    const taskById = new Map(tasks.map((t) => [String(t._id), t]));
    const clientById = new Map(clients.map((c) => [String(c._id), c.companyName]));
    const names = new Map<string, string>();
    for (const m of members) names.set(String(m._id), m.name);
    for (const u of users)   names.set(String(u._id), u.name);

    const write = beginCsv(res, {
      filename: timestampedFilename('time_logs'),
      headers: ['Date', 'Member', 'Project', 'Client', 'Task', 'Task Title', 'Description',
                'Hours', 'Billable', 'Source', 'Status', 'Approved By', 'Approved At'],
      delimiter: delimiterOf(req),
    });

    for (const l of rows as any[]) {
      const p: any = projectById.get(String(l.projectId));
      const t: any = l.taskId ? taskById.get(String(l.taskId)) : null;
      write([
        l.dateKey,
        names.get(String(l.memberId)) || '',
        p?.name || '',
        p?.clientId ? clientById.get(String(p.clientId)) || '' : '',
        t?.key || '',
        t?.title || '',
        l.description || '',
        Math.round((l.durationMinutes / 60) * 100) / 100,
        l.billable ? 'Yes' : 'No',
        l.source,
        l.status,
        l.reviewerId ? names.get(String(l.reviewerId)) || '' : '',
        formatDate(l.reviewedAt, 'YYYY-MM-DD'),
      ]);
    }

    auditExport(req, 'timeLogs', rows.length);
    res.end();
  } catch (err: any) {
    fail(res, err, '[exports/timeLogs]');
  }
}

/** The week grid as a MATRIX — days as columns. Accountants ask for this shape specifically. */
export async function exportTimesheet(req: Request, res: Response): Promise<void> {
  try {
    if (!(await ensureExportAllowed(req, res))) return;
    const workspaceId = (req as any).workspaceId;

    const { from, to } = req.query;
    if (!from || !to) { res.status(400).json({ message: 'from and to are required (YYYY-MM-DD)' }); return; }

    const memberId = req.query.memberId && req.query.memberId !== 'me'
      ? String(req.query.memberId) : String((req as any).userId);

    // Someone else's week only as far as the caller may read it (entries
    // submitted to them), unless owner or Admin — the same rule as the list.
    const sheetFilter: Record<string, any> = {
      workspaceId, memberId, isDeleted: false,
      dateKey: { $gte: String(from), $lte: String(to) },
    };
    const readScope = await timeLogReadScope(req);
    if (readScope) (sheetFilter.$and ||= []).push(readScope);
    const logs = await TimeLog.find(sheetFilter).lean();

    const days: string[] = [];
    const cursor = new Date(`${from}T00:00:00.000Z`);
    const end = new Date(`${to}T00:00:00.000Z`);
    while (cursor <= end) { days.push(cursor.toISOString().slice(0, 10)); cursor.setUTCDate(cursor.getUTCDate() + 1); }

    const projectIds = [...new Set(logs.map((l) => String(l.projectId)))];
    const taskIds = [...new Set(logs.filter((l) => l.taskId).map((l) => String(l.taskId)))];
    const [projects, tasks] = await Promise.all([
      Project.find({ _id: { $in: projectIds } }).select('name').lean(),
      Task.find({ _id: { $in: taskIds } }).select('key title').lean(),
    ]);
    const projectById = new Map(projects.map((p) => [String(p._id), p.name]));
    const taskById = new Map(tasks.map((t) => [String(t._id), t]));

    const rowMap = new Map<string, any>();
    for (const l of logs) {
      const rowKey = `${l.projectId}:${l.taskId ?? 'general'}`;
      if (!rowMap.has(rowKey)) {
        rowMap.set(rowKey, {
          project: projectById.get(String(l.projectId)) || '',
          task: l.taskId ? (taskById.get(String(l.taskId)) as any)?.key || '' : '',
          taskTitle: l.taskId ? (taskById.get(String(l.taskId)) as any)?.title || '' : 'General',
          billable: l.billable,
          cells: Object.fromEntries(days.map((d) => [d, 0])),
        });
      }
      rowMap.get(rowKey).cells[l.dateKey] += l.durationMinutes;
    }

    const write = beginCsv(res, {
      filename: timestampedFilename('timesheet'),
      headers: ['Project', 'Task', 'Task Title', 'Billable', ...days, 'Total'],
      delimiter: delimiterOf(req),
    });

    const dayTotals = Object.fromEntries(days.map((d) => [d, 0]));
    let grand = 0;
    for (const r of rowMap.values()) {
      const cells = days.map((d) => {
        const h = Math.round((r.cells[d] / 60) * 100) / 100;
        dayTotals[d] += r.cells[d];
        return h || '';
      });
      const total = Math.round((days.reduce((s, d) => s + r.cells[d], 0) / 60) * 100) / 100;
      grand += total;
      write([r.project, r.task, r.taskTitle, r.billable ? 'Yes' : 'No', ...cells, total]);
    }
    write(['TOTAL', '', '', '', ...days.map((d) => Math.round((dayTotals[d] / 60) * 100) / 100), Math.round(grand * 100) / 100]);

    auditExport(req, 'timesheet', rowMap.size);
    res.end();
  } catch (err: any) {
    fail(res, err, '[exports/timesheet]');
  }
}

// ─── GANTT ──────────────────────────────────────────────────────────────────

/** Flat schedule — opens in MS Project and Excel. */
export async function exportGantt(req: Request, res: Response): Promise<void> {
  try {
    if (!(await ensureExportAllowed(req, res))) return;
    const workspaceId = (req as any).workspaceId;

    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    (req.query as any).projectId = String(project._id);
    const filter = await buildTaskFilter(req, workspaceId);
    const rows = await Task.find(filter).sort({ startDate: 1, order: 1 }).limit(EXPORT_ROW_CAP).lean();

    const ids = rows.map((t) => t._id);
    const links = await TaskLink.find({ workspaceId, type: 'blocks', isDeleted: false, targetTaskId: { $in: ids } }).lean();
    const keyById = new Map(rows.map((t: any) => [String(t._id), t.key]));
    const blockedBy = new Map<string, string[]>();
    for (const l of links) {
      const arr = blockedBy.get(String(l.targetTaskId)) || [];
      arr.push(keyById.get(String(l.sourceTaskId)) || '');
      blockedBy.set(String(l.targetTaskId), arr);
    }

    const write = beginCsv(res, {
      filename: timestampedFilename(`gantt_${project.key}`),
      headers: ['Key', 'Title', 'Type', 'Start Date', 'End Date', 'Duration (days)', 'Predecessors', '% Complete', 'Assignee'],
      delimiter: delimiterOf(req),
    });

    const memberIds = rows.map((t: any) => t.assigneeId).filter(Boolean);
    const [members, users] = await Promise.all([
      TeamMember.find({ _id: { $in: memberIds } }).select('name').lean(),
      User.find({ _id: { $in: memberIds } }).select('name').lean(),
    ]);
    const names = new Map<string, string>();
    for (const m of members) names.set(String(m._id), m.name);
    for (const u of users)   names.set(String(u._id), u.name);

    for (const t of rows as any[]) {
      const start = t.startDate ? new Date(t.startDate) : null;
      const end = t.dueDate ? new Date(t.dueDate) : null;
      const duration = start && end ? Math.max(1, Math.round((end.getTime() - start.getTime()) / 86400000)) : '';
      write([
        t.key, t.title, t.type,
        formatDate(t.startDate, 'YYYY-MM-DD'),
        formatDate(t.dueDate, 'YYYY-MM-DD'),
        duration,
        joinList(blockedBy.get(String(t._id))),
        t.statusCategory === 'done' ? 100 : t.statusCategory === 'in_progress' ? 50 : 0,
        t.assigneeId ? names.get(String(t.assigneeId)) || '' : '',
      ]);
    }

    auditExport(req, 'gantt', rows.length);
    res.end();
  } catch (err: any) {
    fail(res, err, '[exports/gantt]');
  }
}

// ─── FILES ──────────────────────────────────────────────────────────────────

/** File inventory — what an auditor or a departing client asks for. */
export async function exportProjectFiles(req: Request, res: Response): Promise<void> {
  try {
    if (!(await ensureExportAllowed(req, res))) return;
    const workspaceId = (req as any).workspaceId;

    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const files = await FileAsset.find({ workspaceId, projectId: project._id, status: 'confirmed' })
      .sort({ createdAt: -1 }).limit(EXPORT_ROW_CAP).lean();

    const taskIds = files.filter((f) => f.module === 'taskAttachment').map((f) => f.entityId).filter(Boolean) as any[];
    const [tasks, members, users] = await Promise.all([
      Task.find({ _id: { $in: taskIds } }).select('key').lean(),
      TeamMember.find({ _id: { $in: files.map((f) => f.uploadedBy) } }).select('name').lean(),
      User.find({ _id: { $in: files.map((f) => f.uploadedBy) } }).select('name').lean(),
    ]);
    const taskById = new Map(tasks.map((t) => [String(t._id), t.key]));
    const names = new Map<string, string>();
    for (const m of members) names.set(String(m._id), m.name);
    for (const u of users)   names.set(String(u._id), u.name);

    const write = beginCsv(res, {
      filename: timestampedFilename(`files_${project.key}`),
      headers: ['File Name', 'Size (bytes)', 'Type', 'Source', 'Task', 'Uploaded By', 'Uploaded At'],
      delimiter: delimiterOf(req),
    });

    for (const f of files as any[]) {
      write([
        f.originalName, f.sizeBytes, f.mimeType,
        f.module === 'projectDocument' ? 'project' : f.module === 'taskAttachment' ? 'task' : 'comment',
        f.module === 'taskAttachment' ? taskById.get(String(f.entityId)) || '' : '',
        names.get(String(f.uploadedBy)) || '',
        formatDate(f.createdAt, 'YYYY-MM-DD HH:mm'),
      ]);
    }

    auditExport(req, 'files', files.length);
    res.end();
  } catch (err: any) {
    fail(res, err, '[exports/files]');
  }
}