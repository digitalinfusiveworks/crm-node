import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Task, { TASK_TYPES, TASK_PRIORITIES, MID_LEVEL_TYPES, RELATED_MODULES, type TaskType } from '../models/Task';
import TaskLink, { LINK_TYPES, LINK_INVERSE, LINK_LABEL, type LinkType } from '../models/TaskLink';
import Project from '../models/Project';
import Sprint from '../models/Sprint';
import Milestone from '../models/Milestone';
import { sendErrorResponse } from '../utils/errorResponse';
import { getProjectAccessFilter, canWriteProject, findVisibleProject } from '../utils/projectVisibility';
import { isTaskTypeAllowed, typeNotAllowedMessage, type StatusCategory } from '../config/projectTemplates';
import { assertTaskQuota, QuotaExceededError } from '../utils/quotas';
import { between } from '../utils/lexoRank';
import {
  buildTaskFilter, FilterError, parseSort, resolveTaskRef, csv, bool, PRIORITY_RANK,
  validateTaskFilterValues, findTasksSorted, calendarWeeks,
} from '../services/taskFilters';
import { SprintScope, SprintScopeError, scopeTotals } from '../services/sprintScope';
import {
  fmtDateTime, currentActor, resolveActorName, resolvePerson, resolvePersonByName,
  pushActivity, hydrateTaskPeople, allocateTaskKey, refreshSubtaskCounters,
  refreshProjectProgress, parseQuickAdd, wipColumnCount, wipSprintScope,
  taskAssigneePairs, setTaskPeople,
} from '../services/projectHelpers';
import { createActivityNotification } from '../services/notificationService';
import { syncAutoTimer, syncAutoTimers } from '../services/autoTimer';
import { projectTeam, projectHasTeams, resolveTeamChoice, assigneeAllowedInTeam } from '../services/projectTeams';
import { startOfISTDay, endOfISTDay } from '../utils/istDate';

// ─── Shared plumbing ────────────────────────────────────────────────────────

function fail(res: Response, err: any, tag: string): void {
  if (err instanceof FilterError)        { res.status(400).json({ message: err.message }); return; }
  if (err instanceof QuotaExceededError) { res.status(403).json({ message: err.message, code: err.code, ...err.details }); return; }
  if (err instanceof SprintScopeError)   { res.status(err.status).json({ message: err.message, code: 'SPRINT_SCOPE' }); return; }
  sendErrorResponse(res, err, tag);
}

/** Load a project the caller can see, or send the 404 and return null. */
async function requireVisibleProject(req: Request, res: Response, projectId: any): Promise<any | null> {
  const workspaceId = (req as any).workspaceId;
  const project = await findVisibleProject(req, workspaceId, String(projectId));
  if (!project) { res.status(404).json({ message: 'Project not found' }); return null; }
  return project;
}

/** Load a task plus its project, checking visibility. */
async function loadTask(req: Request, taskId: string): Promise<{ task: any; project: any } | null> {
  const workspaceId = (req as any).workspaceId;
  // A task's own page is addressed by its key (/dashboard/tasks/WEB-142), so
  // a key — current or retired — resolves like an id. A malformed id used to
  // be a 400 CastError; now it is simply "not found".
  // A strict 24-hex test rather than isValidObjectId: Mongoose before v7 took
  // any 12-character string as an id, and "WEBSITES-123" is 12 characters.
  const id = /^[a-f0-9]{24}$/i.test(taskId) ? taskId : await resolveTaskRef(workspaceId, taskId);
  if (!id) return null;
  const task = await Task.findOne({ _id: id, workspaceId, isDeleted: false });
  if (!task) return null;
  const project = await findVisibleProject(req, workspaceId, String(task.projectId));
  if (!project) return null;
  return { task, project };
}

function statusMeta(project: any, statusKey: string): { key: string; category: StatusCategory } | null {
  const found = (project.taskStatuses || []).find((s: any) => s.key === statusKey);
  return found ? { key: found.key, category: found.category } : null;
}

function firstStatus(project: any, category: StatusCategory | string = 'todo'): { key: string; category: StatusCategory } {
  const ordered = [...(project.taskStatuses || [])].sort((a: any, b: any) => a.order - b.order);
  const match = ordered.find((s: any) => s.category === category) || ordered[0];
  return { key: match.key, category: match.category };
}

/**
 * Hierarchy rules — three fixed levels, enforced here rather than hoped for in
 * the UI. epic → story/task/bug → subtask, and nothing deeper.
 */
async function validateHierarchy(
  type: TaskType,
  parentTaskId: any,
  workspaceId: string,
  projectId?: any,
): Promise<string | null> {
  if (!parentTaskId) {
    return type === 'subtask' ? 'A subtask must have a parent task' : null;
  }
  if (type === 'epic') return 'An epic cannot have a parent';

  const parent = await Task.findOne({ _id: parentTaskId, workspaceId, isDeleted: false }).select('type projectId sprintId').lean();
  if (!parent) return 'Parent task not found';
  // A parent in another project would leave the child on one board and its
  // parent on another, with counters, sprints and moves all disagreeing.
  if (projectId && String(parent.projectId) !== String(projectId)) return 'The parent task must be in the same project';

  if (type === 'subtask') {
    if (parent.type === 'subtask') return 'A subtask cannot be nested under another subtask';
    if (parent.type === 'epic')    return 'A subtask cannot sit directly under an epic — put it under a task, story or bug';
    return null;
  }
  if (MID_LEVEL_TYPES.includes(type)) {
    if (parent.type !== 'epic') return `A ${type} can only be parented to an epic`;
    return null;
  }
  return null;
}

/** Rank between two neighbours. The server computes it — a client-sent index is never trusted. */
async function rankBetween(projectId: any, beforeTaskId?: string, afterTaskId?: string): Promise<string> {
  const [before, after] = await Promise.all([
    beforeTaskId ? Task.findOne({ _id: beforeTaskId, projectId }).select('order').lean() : null,
    afterTaskId  ? Task.findOne({ _id: afterTaskId,  projectId }).select('order').lean() : null,
  ]);
  return between(before?.order ?? null, after?.order ?? null);
}

/** A rank at the end of the project's list. */
async function rankAtEnd(projectId: any): Promise<string> {
  const last = await Task.findOne({ projectId, isDeleted: false }).sort({ order: -1 }).select('order').lean();
  return between(last?.order ?? null, null);
}

async function notifyAssignee(opts: {
  workspaceId: string; actorId: string; actorName: string;
  task: any; event: string; title: string; message: string;
}): Promise<void> {
  const { workspaceId, actorId, actorName, task, event, title, message } = opts;
  const recipients = [...new Set([...taskAssigneePairs(task).map((p) => p.id), task.reporterId].filter(Boolean).map(String))];
  if (!recipients.length) return;
  await createActivityNotification({
    workspaceId, actorId,
    baseRecipientIds: recipients,
    module: 'task',
    entityId: String(task._id),
    event, title,
    message: message.replace('{actor}', actorName),
    link: `/dashboard/projects?openId=${task.projectId}&task=${task._id}`,
  });
}

// ─── LIST ───────────────────────────────────────────────────────────────────

export async function listTasks(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    // The one cross-project case: the Tasks tab on a Lead/Deal/Client/Ticket.
    // It is bounded by the CRM record (not an open-ended workspace scan) and
    // limited to projects the caller can see.
    const forRecord = !req.query.projectId && !!req.query.relatedModule && !!req.query.relatedEntityId;
    if (!req.query.projectId && !forRecord) {
      res.status(400).json({
        message: 'projectId is required (or relatedModule + relatedEntityId for a CRM record). Use GET /api/tasks/my for your own tasks across projects, or GET /api/search?types=task to find one by name.',
      });
      return;
    }
    // Validate filter values before spending a DB round trip — a typo'd enum
    // should be a 400 naming the key, not a 500 from a downstream failure.
    validateTaskFilterValues(req);

    if (forRecord) {
      if (!(RELATED_MODULES as readonly string[]).includes(String(req.query.relatedModule))) {
        res.status(400).json({ message: `relatedModule must be one of: ${RELATED_MODULES.join(', ')}` }); return;
      }
      if (!mongoose.isValidObjectId(String(req.query.relatedEntityId))) {
        res.status(400).json({ message: 'relatedEntityId must be a valid id' }); return;
      }
      if (req.query.groupBy) { res.status(400).json({ message: 'groupBy needs a projectId' }); return; }
      const visible = await Project.find(await getProjectAccessFilter(req, workspaceId)).select('_id name key').lean();
      const byId = new Map(visible.map((p: any) => [String(p._id), { _id: p._id, name: p.name, key: p.key }]));
      const filter = await buildTaskFilter(req, workspaceId, { requireProjectId: false });
      filter.projectId = { $in: visible.map((p: any) => p._id) };
      const sort = parseSort(String(req.query.sort || '-updatedAt'), { updatedAt: -1 });
      const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10)  || 1);
      const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '25'), 10) || 25));
      const [rows, total] = await Promise.all([
        findTasksSorted(filter, sort, (page - 1) * limit, limit), // priority sorts by rank
        Task.countDocuments(filter),
      ]);
      await hydrateTaskPeople(rows);
      const tasks = rows.map((t: any) => ({ ...t, project: byId.get(String(t.projectId)) || null }));
      res.json({ tasks, total, page, limit, pages: Math.ceil(total / limit) || 1 });
      return;
    }

    const project = await requireVisibleProject(req, res, req.query.projectId);
    if (!project) return;

    const filter = await buildTaskFilter(req, workspaceId);
    const groupBy = req.query.groupBy ? String(req.query.groupBy) : null;

    if (groupBy) {
      const payload = await groupTasks(req, project, filter, groupBy);
      res.json(payload);
      return;
    }

    const sort = parseSort(String(req.query.sort || 'order'), { order: 1 });
    const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '25'), 10) || 25));

    const [rows, total] = await Promise.all([
      findTasksSorted(filter, sort, (page - 1) * limit, limit), // priority sorts by rank
      Task.countDocuments(filter),
    ]);
    await hydrateTaskPeople(rows);

    res.json({ tasks: rows, total, page, limit, pages: Math.ceil(total / limit) || 1 });
  } catch (err: any) {
    fail(res, err, '[tasks/list]');
  }
}

const GROUPABLE = ['status', 'assignee', 'priority', 'type', 'sprint'];

/**
 * Grouped payload for the board.
 *
 * Pagination is PER GROUP, never global. One page/limit across a whole board
 * is wrong: 200 cards sitting in "Done" would push "In Progress" off the first
 * page entirely.
 */
async function groupTasks(req: Request, project: any, filter: Record<string, any>, groupBy: string) {
  if (!GROUPABLE.includes(groupBy)) {
    throw new FilterError(`groupBy must be one of: ${GROUPABLE.join(', ')}`);
  }
  const limitPerGroup = Math.min(200, Math.max(1, parseInt(String(req.query.limitPerGroup ?? '50'), 10) || 50));

  let buckets: { key: string; label: string; color?: string; wipLimit?: number | null; extra?: any }[] = [];

  if (groupBy === 'status') {
    buckets = [...(project.taskStatuses || [])]
      .sort((a: any, b: any) => a.order - b.order)
      .map((s: any) => ({ key: s.key, label: s.label, color: s.color, wipLimit: s.wipLimit ?? null }));
  } else if (groupBy === 'priority') {
    buckets = [...TASK_PRIORITIES].reverse().map((p) => ({ key: p, label: p }));
  } else if (groupBy === 'type') {
    buckets = TASK_TYPES.map((t) => ({ key: t, label: t }));
  } else if (groupBy === 'sprint') {
    const sprints = await Sprint.find({ projectId: project._id, isDeleted: false }).sort({ startDate: 1 }).lean();
    buckets = sprints.map((s) => ({ key: String(s._id), label: s.name }));
    buckets.push({ key: 'none', label: 'Backlog' });
  } else {
    const people = await Task.distinct('assigneeId', filter);
    buckets = people.map((p: any) => ({ key: p ? String(p) : 'unassigned', label: p ? String(p) : 'Unassigned' }));
    if (!buckets.some((b) => b.key === 'unassigned')) buckets.push({ key: 'unassigned', label: 'Unassigned' });
  }

  const field = groupBy === 'assignee' ? 'assigneeId'
    : groupBy === 'sprint' ? 'sprintId'
    : groupBy;

  const groups = await Promise.all(buckets.map(async (b) => {
    const value = (b.key === 'unassigned' || b.key === 'none') ? null : b.key;
    const groupFilter = { ...filter, [field]: value };
    // WIP counted as the board and the drag check count it (cards on the
    // board, within the filtered sprint if any) — never the filtered total.
    const sprintScope = filter.sprintId === null || typeof filter.sprintId === 'string'
      || filter.sprintId instanceof mongoose.Types.ObjectId ? filter.sprintId : undefined;
    const [items, total, wipCount] = await Promise.all([
      Task.find(groupFilter).sort({ order: 1 }).limit(limitPerGroup).lean(),
      Task.countDocuments(groupFilter),
      groupBy === 'status' && b.wipLimit ? wipColumnCount(project._id, b.key, { sprintId: sprintScope }) : Promise.resolve(null),
    ]);
    await hydrateTaskPeople(items);
    return {
      key: b.key,
      label: b.label,
      color: b.color,
      wipLimit: b.wipLimit ?? null,
      // Reported so the UI can colour the header red. Soft by default — the
      // move still succeeds unless settings.enforceWipLimit is on.
      wipBreached: b.wipLimit ? (wipCount ?? total) > b.wipLimit : false,
      total,
      items,
      nextCursor: items.length < total ? String(items[items.length - 1]?.order ?? '') : null,
    };
  }));

  return { groupBy, groups, limitPerGroup };
}

// ─── MY TASKS ───────────────────────────────────────────────────────────────

/**
 * The one cross-project list. Bounded by assignee = caller (a person has tens
 * of tasks, not tens of thousands), so it needs no projectId and can't
 * degrade into an unbounded scan.
 *
 * Project visibility is deliberately ignored here: if it's assigned to you,
 * you see it.
 */
export async function listMyTasks(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const userId = (req as any).userId;

    const filter = await buildTaskFilter(req, workspaceId, { requireProjectId: false });
    // Mine = I'm the primary assignee OR one of several. (Any assigneeId a client
    // sent is replaced: My Tasks is always the caller's.)
    delete filter.assigneeId;
    (filter.$and ||= []).push({ $or: [{ assigneeId: userId }, { 'assignees.memberId': userId }] });

    if (bool(req.query.includeArchivedProjects) !== true) {
      const archived = await Project.find({ workspaceId, isArchived: true }).select('_id').lean();
      // Added ALONGSIDE any projectId narrowing the caller asked for —
      // overwriting filter.projectId silently dropped that filter.
      if (archived.length) (filter.$and ||= []).push({ projectId: { $nin: archived.map((p) => p._id) } });
    }

    const rows = await Task.find(filter).sort({ dueDate: 1, order: 1 }).limit(500).lean();
    await hydrateTaskPeople(rows);

    const projectIds = [...new Set(rows.map((t: any) => String(t.projectId)))];
    const projects = await Project.find({ _id: { $in: projectIds } }).select('name key taskStatuses').lean();
    const projectById = new Map(projects.map((p) => [String(p._id), p]));
    for (const t of rows as any[]) {
      const p: any = projectById.get(String(t.projectId));
      t.project = p ? { _id: p._id, name: p.name, key: p.key } : null;
      // Rows from many projects: carry the column's own label ("Awaiting
      // sign-off"), since the screen has no single project to look it up in.
      t.statusLabel = p?.taskStatuses?.find((s: any) => s.key === t.status)?.label ?? null;
    }

    // Due dates are calendar days (stored as UTC midnight), so compare whole
    // IST days — the same rule as the dueState filter. Comparing against "now"
    // made everything due today read as overdue from 05:30 IST.
    const now = new Date();
    const todayStart = startOfISTDay(now).getTime();
    const todayEnd   = endOfISTDay(now).getTime();
    // "This week" is the rest of the calendar week (to Sunday, IST), the same
    // meaning as dueState=this_week.
    const weekEnd    = calendarWeeks(now).thisEnd.getTime();

    const groups: Record<string, any[]> = { overdue: [], today: [], this_week: [], later: [], no_date: [] };
    for (const t of rows as any[]) {
      if (!t.dueDate) { groups.no_date.push(t); continue; }
      const due = new Date(t.dueDate).getTime();
      if (due < todayStart) {
        // Finished work from past days is history, not "today".
        if (t.statusCategory !== 'done') groups.overdue.push(t);
        continue;
      }
      if (due <= todayEnd)                groups.today.push(t);
      else if (due <= weekEnd)            groups.this_week.push(t);
      else                                groups.later.push(t);
    }

    const total = Object.values(groups).reduce((n, g) => n + g.length, 0);
    res.json({ groups, total });
  } catch (err: any) {
    fail(res, err, '[tasks/my]');
  }
}

/** Counts only — kept separate so the nav badge never fetches full task bodies. */
export async function myTaskSummary(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const userId = (req as any).userId;
    // Same scope as GET /tasks/my (archived projects excluded by default), so
    // the nav badge never disagrees with the list it opens.
    const archived = await Project.find({ workspaceId, isArchived: true }).select('_id').lean();
    const base: Record<string, any> = {
      workspaceId, isDeleted: false,
      $and: [{ $or: [{ assigneeId: userId }, { 'assignees.memberId': userId }] }],
      ...(archived.length ? { projectId: { $nin: archived.map((p) => p._id) } } : {}),
    };
    const now = new Date();
    const todayStart = startOfISTDay(now);
    const todayEnd   = endOfISTDay(now);

    const [open, overdue, dueToday, done] = await Promise.all([
      Task.countDocuments({ ...base, statusCategory: { $ne: 'done' } }),
      Task.countDocuments({ ...base, statusCategory: { $ne: 'done' }, dueDate: { $ne: null, $lt: todayStart } }),
      Task.countDocuments({ ...base, statusCategory: { $ne: 'done' }, dueDate: { $gte: todayStart, $lte: todayEnd } }),
      Task.countDocuments({ ...base, statusCategory: 'done' }),
    ]);

    res.json({ open, overdue, dueToday, done });
  } catch (err: any) {
    fail(res, err, '[tasks/my/summary]');
  }
}

// ─── REPORTER ───────────────────────────────────────────────────────────────

/**
 * Validate a reporter picked by the caller. The reporter is NOT the project
 * owner by default - it is whoever the task says it is - but it has to be
 * someone who is actually on the project (its owner or one of its members).
 */
async function resolveReporter(
  workspaceId: string, project: any, reporterId: any, reporterModel?: string,
): Promise<{ ok: true; ref: PersonRef } | { ok: false; status: number; message: string; code?: string }> {
  const picked = await resolvePerson(workspaceId, reporterId, reporterModel);
  if (!picked) return { ok: false, status: 404, message: 'That person was not found in this workspace' };
  const onProject = String(project.ownerId) === String(picked.id)
    || (project.members || []).some((m: any) => String(m.memberId) === String(picked.id));
  if (!onProject) {
    return { ok: false, status: 422, message: 'The reporter has to be someone on this project', code: 'REPORTER_NOT_ON_PROJECT' };
  }
  return { ok: true, ref: picked as PersonRef };
}

// ─── CREATE ─────────────────────────────────────────────────────────────────

export async function createTask(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const {
      projectId, title, quickAdd, description, type, status, priority,
      parentTaskId, sprintId, milestoneId,
      startDate, dueDate, estimateHours, storyPoints, labels, checklist,
      beforeTaskId, afterTaskId, teamId, reporterId: reporterIdRaw, reporterModel: reporterModelRaw,
    } = req.body ?? {};

    if (!projectId) { res.status(400).json({ message: 'projectId is required' }); return; }
    if (!title && !quickAdd) { res.status(400).json({ message: 'title (or quickAdd) is required' }); return; }

    const project = await requireVisibleProject(req, res, projectId);
    if (!project) return;
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }
    if (project.isArchived) { res.status(422).json({ message: 'This project is archived' }); return; }

    // Quick-add fills in anything the explicit body didn't specify.
    const parsed = quickAdd ? parseQuickAdd(String(quickAdd)) : null;
    const finalTitle = String(title || parsed?.title || '').trim();
    if (!finalTitle) { res.status(400).json({ message: 'title is required' }); return; }

    const finalType: TaskType = (type || parsed?.type || 'task') as TaskType;
    if (!TASK_TYPES.includes(finalType)) {
      res.status(400).json({ message: `type must be one of: ${TASK_TYPES.join(', ')}` }); return;
    }
    // Standard projects are Task + Bug only (Software projects also get Story and Epic).
    if (!isTaskTypeAllowed(project.template, finalType)) {
      res.status(422).json({ message: typeNotAllowedMessage(finalType), code: 'TYPE_NOT_ALLOWED' }); return;
    }
    const finalPriority = priority || parsed?.priority || 'medium';
    if (!TASK_PRIORITIES.includes(finalPriority)) {
      res.status(400).json({ message: `priority must be one of: ${TASK_PRIORITIES.join(', ')}` }); return;
    }

    const hierarchyError = await validateHierarchy(finalType, parentTaskId, workspaceId, project._id);
    if (hierarchyError) { res.status(422).json({ message: hierarchyError }); return; }

    const activeCount = await Task.countDocuments({ workspaceId, isDeleted: false, statusCategory: { $ne: 'done' } });
    await assertTaskQuota(workspaceId, activeCount);

    // Status: explicit, or the project's first todo column.
    let resolvedStatus = status ? statusMeta(project, status) : null;
    if (status && !resolvedStatus) {
      res.status(400).json({ message: `status "${status}" is not a column on this project` }); return;
    }
    if (!resolvedStatus) resolvedStatus = firstStatus(project, 'todo');

    // Team = which team does this work. It is just a field: it doesn't change the
    // task key or which board/sprint the task lives in. The one asked for wins;
    // otherwise a child starts with its parent's team; otherwise none.
    let team: any = null;
    if (teamId) {
      const choice = resolveTeamChoice(project, teamId);
      if (!choice.ok) { res.status(choice.status).json({ message: choice.message, code: 'TEAM_REQUIRED' }); return; }
      team = choice.team;
    } else if (parentTaskId) {
      const p = await Task.findOne({ _id: parentTaskId, projectId: project._id, isDeleted: false }).select('teamId').lean();
      team = p?.teamId ? projectTeam(project, p.teamId) : null;
    }

    // People: the MAIN person (assigneeId, a name, quick-add's @mention, or the
    // project default) plus anyone else working on it (otherAssigneeIds). Only the
    // main person has to be on the task's team; the others can be anyone.
    const ppl = await readPeople(workspaceId, req.body ?? {});
    if (!ppl.ok) { res.status(ppl.status).json({ message: ppl.message, code: ppl.code }); return; }
    let assignee: PersonRef | null = ppl.primary;
    const explicitAssignee = !!assignee || !!parsed?.assigneeName;
    if (!assignee && !ppl.hasPrimary) {
      if (parsed?.assigneeName) {
        assignee = await resolvePersonByName(workspaceId, String(parsed.assigneeName));
      } else if (project.defaultAssigneeId) {
        assignee = { id: project.defaultAssigneeId, model: project.defaultAssigneeModel };
      }
    }
    // A bad explicit pick is an error; a project-default main person outside the
    // team is quietly dropped.
    if (assignee && team && !(await assigneeAllowedInTeam(workspaceId, team.teamId, assignee))) {
      if (explicitAssignee) {
        res.status(422).json({ message: 'The main person has to be on the selected team', code: 'ASSIGNEE_NOT_IN_TEAM' }); return;
      }
      assignee = null;
    }
    const otherPeople: PersonRef[] = (ppl.others || []).filter((p) => !assignee || String(p.id) !== String(assignee.id));
    const everyone: PersonRef[] = [...(assignee ? [assignee] : []), ...otherPeople];

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);

    // Reporter: whoever the caller picks (must be on the project), otherwise
    // whoever is filing the task. It is never taken from the project owner.
    let reporter: { id: any; model: 'User' | 'TeamMember' } = { id: actor.id, model: actor.model as any };
    if (reporterIdRaw) {
      const r = await resolveReporter(workspaceId, project, reporterIdRaw, reporterModelRaw);
      if (!r.ok) { res.status(r.status).json({ message: r.message, code: r.code }); return; }
      reporter = { id: r.ref.id, model: r.ref.model };
    }

    // A subtask inherits its parent's sprint — splitting a task across sprints
    // makes the burndown meaningless. Any other sprint must be this project's
    // and not completed, and joining a RUNNING sprint is recorded as scope
    // added mid-sprint, exactly as the scope endpoint records it (§6).
    const scope = new SprintScope(project._id, actorName);
    let finalSprintId = sprintId ?? null;
    let parent: any = null;
    if (parentTaskId) {
      parent = await Task.findOne({ _id: parentTaskId, projectId: project._id, isDeleted: false })
        .select('sprintId storyPoints estimateHours').lean();
      finalSprintId = parent?.sprintId ?? null;
    }
    // An epic spans sprints; only its stories are sprint work.
    if (finalType === 'epic') finalSprintId = null;
    const joinSprint = !parentTaskId && finalSprintId ? await scope.targetFor(finalSprintId, team?.teamId) : null;

    if (milestoneId && !(await Milestone.exists({ _id: milestoneId, projectId: project._id, isDeleted: false }))) {
      res.status(404).json({ message: 'Milestone not found in this project' }); return;
    }
    const intoDone = resolvedStatus.category === 'done';

    const order = (beforeTaskId || afterTaskId)
      ? await rankBetween(project._id, beforeTaskId, afterTaskId)
      : await rankAtEnd(project._id);

    const key = await allocateTaskKey(project._id, team?.teamId);
    const finalDue = dueDate ?? parsed?.dueDate ?? null;

    const task = await Task.create({
      workspaceId,
      projectId: project._id,
      teamId: team?.teamId ?? null,
      key,
      title: finalTitle,
      description,
      type: finalType,
      status: resolvedStatus.key,
      statusCategory: resolvedStatus.category,
      // Created straight into a done column: same side effects as a drag there.
      completedAt: intoDone ? new Date() : null,
      priority: finalPriority,
      assigneeId:    assignee?.id    ?? null,
      assigneeModel: assignee?.model ?? null,
      assignees:     everyone.map((p) => ({ memberId: p.id, memberModel: p.model })),
      reporterId:    reporter.id,
      reporterModel: reporter.model,
      parentTaskId: parentTaskId ?? null,
      sprintId: finalSprintId,
      milestoneId: milestoneId ?? null,
      order,
      startDate: startDate ?? null,
      dueDate: finalDue,
      estimateHours: estimateHours ?? null,
      remainingEstimate: intoDone ? 0 : (estimateHours ?? null),
      storyPoints: storyPoints ?? null,
      labels: [...(Array.isArray(labels) ? labels : []), ...(parsed?.labels ?? [])],
      checklist: Array.isArray(checklist) ? checklist : [],
      activity: [{ at: new Date(), text: `Task created on ${fmtDateTime(new Date())}`, actor: actorName, type: 'created' }],
    });

    if (joinSprint) {
      await scope.record(joinSprint, task, 'added', scopeTotals([task]));
    } else if (parent && finalSprintId) {
      // A new subtask of a task in the running sprint adds work to it when the
      // parent carries no estimate / points of its own.
      const added = {
        points: parent.storyPoints > 0 ? 0 : Number(storyPoints) || 0,
        hours: parent.estimateHours > 0 ? 0 : Number(estimateHours) || 0,
        count: 0,
      };
      if (added.points || added.hours) await scope.record(await scope.sprint(finalSprintId), task, 'added', added);
    }
    await scope.flush();

    await refreshSubtaskCounters(parentTaskId);
    await refreshProjectProgress(project._id);
    await syncAutoTimer(task._id);   // a task created straight into In Progress starts its clock

    const toNotify = everyone.map((p) => String(p.id)).filter((id) => id !== String(actor.id));
    if (toNotify.length) {
      await createActivityNotification({
        workspaceId,
        actorId: String(actor.id),
        baseRecipientIds: toNotify,
        module: 'task',
        entityId: String(task._id),
        event: 'task_assigned',
        title: `Assigned: ${task.key}`,
        message: `${actorName} assigned you "${task.title}"`,
        link: `/dashboard/projects?openId=${project._id}&task=${task._id}`,
      });
    }

    const out = task.toObject();
    await hydrateTaskPeople([out]);
    res.status(201).json({ task: out, ...(parsed ? { parsed } : {}) });
  } catch (err: any) {
    fail(res, err, '[tasks/create]');
  }
}

/**
 * Bulk create from a newline-separated list, quick-add parsing applied per
 * line. Planning sessions produce twenty tasks at once; creating them one
 * modal at a time is where people give up and go back to a spreadsheet.
 */
export async function bulkCreateTasks(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { projectId, lines, text, parentTaskId, sprintId, status, teamId } = req.body ?? {};

    if (!projectId) { res.status(400).json({ message: 'projectId is required' }); return; }
    const rawLines: string[] = Array.isArray(lines)
      ? lines
      : String(text || '').split('\n');
    const cleaned = rawLines.map((l) => String(l).trim()).filter(Boolean);
    if (!cleaned.length) { res.status(400).json({ message: 'lines[] or text is required' }); return; }
    if (cleaned.length > 200) { res.status(400).json({ message: 'At most 200 tasks per bulk create' }); return; }

    const project = await requireVisibleProject(req, res, projectId);
    if (!project) return;
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const activeCount = await Task.countDocuments({ workspaceId, isDeleted: false, statusCategory: { $ne: 'done' } });
    await assertTaskQuota(workspaceId, activeCount + cleaned.length - 1);

    const resolvedStatus = status ? statusMeta(project, status) : firstStatus(project, 'todo');
    if (!resolvedStatus) { res.status(400).json({ message: `status "${status}" is not a column on this project` }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);

    // Same rules as a single create: a parent must be in this project and able
    // to hold children, children inherit its sprint, and any other sprint must
    // be this project's, not completed — joining a running one is recorded as
    // scope change. All checked before the first line is created.
    let parent: any = null;
    if (parentTaskId) {
      parent = await Task.findOne({ _id: parentTaskId, projectId: project._id, isDeleted: false }).select('type sprintId teamId').lean();
      if (!parent) { res.status(404).json({ message: 'Parent task not found in this project' }); return; }
      if (parent.type === 'subtask') { res.status(422).json({ message: 'A subtask cannot have children' }); return; }
    }
    // Every line lands in one team: the parent's, or the chosen one.
    let bulkTeam: any = null;
    if (parent) {
      bulkTeam = parent.teamId ? projectTeam(project, parent.teamId) : null;
    } else {
      const choice = resolveTeamChoice(project, teamId);
      if (!choice.ok) { res.status(choice.status).json({ message: choice.message, code: 'TEAM_REQUIRED' }); return; }
      bulkTeam = choice.team;
    }
    const scope = new SprintScope(project._id, actorName);
    const joinSprint = !parent && sprintId ? await scope.targetFor(sprintId, bulkTeam?.teamId) : null;
    const lineSprintId = parent ? (parent.sprintId ?? null) : (joinSprint?._id ?? null);
    // The type each line may hold at its level (epic → task/story/bug → subtask).
    // A type the project's template doesn't offer (Story/Epic in a Standard project) falls back to a task.
    const typeFor = (t?: TaskType): TaskType =>
      !parent ? (t && t !== 'subtask' && isTaskTypeAllowed(project.template, t) ? t : 'task')
      : parent.type === 'epic' ? (t && MID_LEVEL_TYPES.includes(t) && isTaskTypeAllowed(project.template, t) ? t : 'task')
      : 'subtask';

    let cursor = await rankAtEnd(project._id);
    const created: any[] = [];
    const failed: { line: string; reason: string }[] = [];

    for (const line of cleaned) {
      try {
        const parsed = parseQuickAdd(line);
        let assignee = parsed.assigneeName ? await resolvePersonByName(workspaceId, parsed.assigneeName) : null;
        if (assignee && bulkTeam && !(await assigneeAllowedInTeam(workspaceId, bulkTeam.teamId, assignee))) {
          throw new Error(`@${parsed.assigneeName} is not in the ${bulkTeam.key} team`);
        }
        const key = await allocateTaskKey(project._id, bulkTeam?.teamId);
        const lineType = typeFor(parsed.type);
        // An epic spans sprints; only the work under it joins one.
        const lineInSprint = lineType !== 'epic';
        const task = await Task.create({
          workspaceId,
          projectId: project._id,
          teamId: bulkTeam?.teamId ?? null,
          key,
          title: parsed.title,
          type: lineType,
          status: resolvedStatus.key,
          statusCategory: resolvedStatus.category,
          completedAt: resolvedStatus.category === 'done' ? new Date() : null,
          priority: parsed.priority || 'medium',
          assigneeId:    assignee?.id    ?? null,
          assigneeModel: assignee?.model ?? null,
          assignees:     assignee ? [{ memberId: assignee.id, memberModel: assignee.model }] : [],
          reporterId: actor.id,
          reporterModel: actor.model,
          parentTaskId: parent?._id ?? null,
          sprintId: lineInSprint ? lineSprintId : null,
          order: cursor,
          dueDate: parsed.dueDate ?? null,
          labels: parsed.labels,
          activity: [{ at: new Date(), text: `Task created on ${fmtDateTime(new Date())}`, actor: actorName, type: 'created' }],
        });
        cursor = between(cursor, null);
        created.push(task.toObject());
        if (joinSprint && lineInSprint) await scope.record(joinSprint, task, 'added', scopeTotals([task]));
      } catch (e: any) {
        // One bad line shouldn't lose the other nineteen.
        failed.push({ line, reason: e?.message || 'Could not create' });
      }
    }

    await scope.flush();
    await refreshSubtaskCounters(parent?._id);
    await refreshProjectProgress(project._id);
    await hydrateTaskPeople(created);

    res.status(201).json({ created, createdCount: created.length, failed });
  } catch (err: any) {
    fail(res, err, '[tasks/bulkCreate]');
  }
}

// ─── READ ONE ───────────────────────────────────────────────────────────────

export async function getTask(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }

    const task = loaded.task.toObject();
    await hydrateTaskPeople([task]);

    const [subtasks, links, parent] = await Promise.all([
      Task.find({ parentTaskId: task._id, isDeleted: false }).sort({ order: 1 }).lean(),
      buildLinkPayload(req, task._id),
      // The breadcrumb above the title ("WEB-7 / WEB-142") needs the parent's key.
      task.parentTaskId
        ? Task.findOne({ _id: task.parentTaskId, isDeleted: false }).select('key title type statusCategory').lean()
        : Promise.resolve(null),
    ]);
    await hydrateTaskPeople(subtasks);

    res.json({ task: { ...task, subtasks, links, parent, project: { _id: loaded.project._id, name: loaded.project.name, key: loaded.project.key } } });
  } catch (err: any) {
    fail(res, err, '[tasks/get]');
  }
}

// ─── UPDATE ─────────────────────────────────────────────────────────────────

const TASK_EDITABLE = [
  'title', 'description', 'priority', 'startDate', 'dueDate',
  'estimateHours', 'remainingEstimate', 'storyPoints', 'labels',
  'isBlocked', 'blockedReason', 'milestoneId',
] as const;

export async function updateTask(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    // Optimistic locking. Without it, two people editing a description means
    // the second save silently destroys the first — the single most common
    // "the tool ate my work" complaint in collaborative software.
    if (req.body?.expectedUpdatedAt) {
      const expected = new Date(req.body.expectedUpdatedAt).getTime();
      if (expected !== task.updatedAt.getTime()) {
        res.status(409).json({
          message: 'This task was changed by someone else while you were editing.',
          code: 'STALE_WRITE',
          currentUpdatedAt: task.updatedAt,
          current: { title: task.title, description: task.description },
        });
        return;
      }
    }

    if (req.body?.priority && !TASK_PRIORITIES.includes(req.body.priority)) {
      res.status(400).json({ message: `priority must be one of: ${TASK_PRIORITIES.join(', ')}` }); return;
    }
    if (req.body?.milestoneId && !(await Milestone.exists({ _id: req.body.milestoneId, projectId: task.projectId, isDeleted: false }))) {
      res.status(404).json({ message: 'Milestone not found in this project' }); return;
    }

    const changed: string[] = [];
    for (const field of TASK_EDITABLE) {
      if (!(field in (req.body ?? {}))) continue;
      const next = req.body[field];
      if (JSON.stringify((task as any)[field]) === JSON.stringify(next)) continue;
      (task as any)[field] = next;
      changed.push(field);
    }

    // Changing the estimate resets what's left, unless the caller set it too.
    if (changed.includes('estimateHours') && !('remainingEstimate' in (req.body ?? {}))) {
      task.remainingEstimate = req.body.estimateHours ?? null;
    }

    if (req.body?.type && req.body.type !== task.type) {
      if (!TASK_TYPES.includes(req.body.type)) {
        res.status(400).json({ message: `type must be one of: ${TASK_TYPES.join(', ')}` }); return;
      }
      if (!isTaskTypeAllowed(project.template, req.body.type)) {
        res.status(422).json({ message: typeNotAllowedMessage(req.body.type), code: 'TYPE_NOT_ALLOWED' }); return;
      }
      const err = await validateHierarchy(req.body.type, task.parentTaskId, (req as any).workspaceId, task.projectId);
      if (err) { res.status(422).json({ message: err }); return; }
      task.type = req.body.type;
      changed.push('type');
    }

    // A task has exactly ONE reporter. It starts as whoever filed the task and
    // can be changed to anyone on the project - never cleared.
    if (req.body?.reporterId !== undefined) {
      const r = await resolveReporter((req as any).workspaceId, project, req.body.reporterId, req.body.reporterModel);
      if (!r.ok) { res.status(r.status).json({ message: r.message, code: r.code }); return; }
      const picked = r.ref;
      if (String(task.reporterId) !== String(picked.id) || task.reporterModel !== picked.model) {
        task.reporterId = picked.id as any;
        task.reporterModel = picked.model;
        task.markModified('reporterId');
        task.markModified('reporterModel');
        changed.push('reporter');
      }
    }

    if (!changed.length) {
      const out = task.toObject();
      await hydrateTaskPeople([out]);
      res.json({ task: out, changed: [] });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    pushActivity(task, { text: `Updated ${changed.join(', ')} on ${fmtDateTime(new Date())}`, actor: actorName, type: 'updated' });
    // The version check above and this write must be ONE operation, or two
    // saves landing together both pass it. $where makes the save conditional
    // on updatedAt being unchanged since this request read the task.
    if (req.body?.expectedUpdatedAt) (task as any).$where = { updatedAt: new Date(task.updatedAt) };
    try {
      await task.save();
    } catch (e: any) {
      if (e?.name !== 'DocumentNotFoundError') throw e;
      const fresh = await Task.findById(task._id).select('title description updatedAt').lean();
      res.status(409).json({
        message: 'This task was changed by someone else while you were editing.',
        code: 'STALE_WRITE',
        currentUpdatedAt: fresh?.updatedAt ?? null,
        current: { title: fresh?.title, description: fresh?.description },
      });
      return;
    }

    const out = task.toObject();
    await hydrateTaskPeople([out]);
    res.json({ task: out, changed });
  } catch (err: any) {
    fail(res, err, '[tasks/update]');
  }
}

// ─── BOARD MOVE ─────────────────────────────────────────────────────────────

/**
 * Board drag. The body carries the two NEIGHBOURS, not an index — the server
 * computes the rank between them, so two people dragging at once can't
 * corrupt the ordering.
 */
export async function moveTaskStatus(req: Request, res: Response): Promise<void> {
  try {
    const { status, beforeTaskId, afterTaskId } = req.body ?? {};
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const meta = statusMeta(project, status);
    if (!meta) { res.status(400).json({ message: `status "${status}" is not a column on this project` }); return; }

    // WIP limit: soft by default — warn in the response but allow the move.
    const column = (project.taskStatuses || []).find((s: any) => s.key === status);
    let wipWarning: any = null;
    // Counted exactly as the board header counts it — cards on the board, in
    // this task's sprint on a sprint project — so a column that looks under
    // its limit never rejects the drop. Child tasks aren't board cards.
    if (column?.wipLimit && !task.parentTaskId) {
      const inColumn = await wipColumnCount(project._id, status, {
        sprintId: wipSprintScope(project, task.sprintId), excludeTaskId: task._id,
      });
      if (inColumn + 1 > column.wipLimit) {
        if (project.settings?.enforceWipLimit) {
          res.status(422).json({
            message: `"${column.label}" has a WIP limit of ${column.wipLimit} and is full.`,
            code: 'WIP_LIMIT_REACHED',
            limit: column.wipLimit, current: inColumn,
          });
          return;
        }
        wipWarning = { column: column.label, limit: column.wipLimit, current: inColumn + 1 };
      }
    }

    const previousStatus = task.status;
    const wasDone = task.statusCategory === 'done';
    task.status = meta.key;
    task.statusCategory = meta.category as any;
    // A drag sends neighbours; a status picked from a dropdown (drawer, backlog
    // row) sends none, and must keep the task's place. The rank is global per
    // project, so a column change alone needs no new rank — and between(null,
    // null) is 'n', which used to drop the task into the middle of the backlog.
    if (beforeTaskId || afterTaskId) task.order = await rankBetween(project._id, beforeTaskId, afterTaskId);

    const nowDone = meta.category === 'done';
    if (nowDone && !wasDone) { task.completedAt = new Date(); task.remainingEstimate = 0; }
    if (!nowDone && wasDone) task.completedAt = null;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    pushActivity(task, {
      text: `Moved from ${previousStatus} to ${meta.key} on ${fmtDateTime(new Date())}`,
      actor: actorName, type: 'status_changed',
    });
    await task.save();

    await refreshSubtaskCounters(task.parentTaskId);
    await refreshProjectProgress(project._id);
    // The clock follows the column: starts in In Progress, stops in Review, Backlog, Done...
    await syncAutoTimer(task._id);

    if (nowDone && !wasDone) {
      await notifyAssignee({
        workspaceId: (req as any).workspaceId, actorId: String(actor.id), actorName, task,
        event: 'task_completed',
        title: `Completed: ${task.key}`,
        message: `{actor} completed "${task.title}"`,
      });
    }

    res.json({ task: task.toObject(), wipWarning });
  } catch (err: any) {
    fail(res, err, '[tasks/moveStatus]');
  }
}

/** Reorder within the same column. */
export async function moveTask(req: Request, res: Response): Promise<void> {
  try {
    const { beforeTaskId, afterTaskId } = req.body ?? {};
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    task.order = await rankBetween(project._id, beforeTaskId, afterTaskId);
    await task.save();
    res.json({ task: { _id: task._id, order: task.order } });
  } catch (err: any) {
    fail(res, err, '[tasks/move]');
  }
}

// ─── ASSIGN / SCHEDULE ──────────────────────────────────────────────────────

type PersonRef = { id: any; model: 'User' | 'TeamMember' };

/**
 * Read the people fields of a request body.
 *
 *   assigneeId (+ assigneeModel)   the ONE assignee; null/"" = unassigned
 *   assigneeName                   the assignee by name (legacy / quick-add)
 *   assigneeIds: [id, ...]         older form: only the first entry is used
 *
 * `hasPrimary` is false when the body said nothing about the assignee.
 * `others` is always empty - a task has a single assignee.
 */
async function readPeople(workspaceId: string, body: any): Promise<
  | { ok: true; primary: PersonRef | null; hasPrimary: boolean; others: PersonRef[] }
  | { ok: false; status: number; message: string; code?: string }
> {
  let primaryRaw: { id: any; model?: string } | null | undefined;

  const list: { id: any; model?: string }[] | null = Array.isArray(body.assigneeIds)
    ? body.assigneeIds.map((id: any) => ({ id }))
    : Array.isArray(body.assignees)
      ? body.assignees.map((a: any) => ({ id: a?.memberId ?? a?._id ?? a?.id, model: a?.memberModel ?? a?.model }))
      : null;
  // A task has ONE assignee. The older list forms still work (the first entry
  // is the assignee) and `otherAssigneeIds` is ignored.
  if (list) primaryRaw = list[0] ?? null;
  else if (body.assigneeId !== undefined) primaryRaw = body.assigneeId ? { id: body.assigneeId, model: body.assigneeModel } : null;

  let primary: PersonRef | null = null;
  const hasPrimary = primaryRaw !== undefined || !!body.assigneeName;
  if (primaryRaw) {
    primary = await resolvePerson(workspaceId, primaryRaw.id, primaryRaw.model);
    if (!primary) return { ok: false, status: 404, message: 'That person was not found in this workspace' };
  } else if (primaryRaw === undefined && body.assigneeName) {
    primary = await resolvePersonByName(workspaceId, String(body.assigneeName));
    if (!primary) return { ok: false, status: 404, message: 'That person was not found in this workspace' };
  }
  return { ok: true, primary, hasPrimary, others: [] };
}

/**
 * After a team change the assignee must still be on the team. If they aren't,
 * the task is unassigned until someone from the team is picked.
 */
async function dropMainIfNotOnTeam(workspaceId: string, teamId: any, task: any): Promise<void> {
  if (!teamId || !task.assigneeId) return;
  const main = { id: task.assigneeId, model: task.assigneeModel };
  if (await assigneeAllowedInTeam(workspaceId, teamId, main)) return;
  setTaskPeople(task, null, []);
}

/**
 * Set the task's ONE assignee (null = unassigned). See readPeople() for the
 * body. The assignee has to be on the task's team when it has one.
 */
export async function assignTask(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const ppl = await readPeople(workspaceId, req.body ?? {});
    if (!ppl.ok) { res.status(ppl.status).json({ message: ppl.message, code: ppl.code }); return; }

    const main = ppl.primary;   // null = no main person (also what an empty body means, as before)
    if (main && task.teamId && !(await assigneeAllowedInTeam(workspaceId, task.teamId, main))) {
      res.status(422).json({ message: 'The main person has to be on this task\'s team', code: 'ASSIGNEE_NOT_IN_TEAM' }); return;
    }
    const before = new Set(taskAssigneePairs(task).map((p) => String(p.id)));
    const others: PersonRef[] = [];   // one assignee only - saving clears anyone left over from the old "also working" list
    setTaskPeople(task, main, others);

    const after = taskAssigneePairs(task);
    const added = after.filter((p) => !before.has(String(p.id)));

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const mainName = main ? await resolveActorName(main.id, main.model) : null;
    pushActivity(task, { text: `Assigned to ${mainName || 'nobody'} on ${fmtDateTime(new Date())}`, actor: actorName, type: 'assigned' });
    await task.save();
    await syncAutoTimer(task._id);   // a reassigned task's clock moves to the new assignee

    // Warn (don't block) if the due date lands on approved leave - for the people just added.
    let leaveWarning: string | null = null;
    if (task.dueDate) {
      for (const p of added) {
        leaveWarning = await checkLeaveConflict(workspaceId, p.id, task.dueDate);
        if (leaveWarning) break;
      }
    }

    // Tell the people who were just added - not everyone again on every edit.
    const toNotify = added.filter((p) => String(p.id) !== String(actor.id)).map((p) => String(p.id));
    if (toNotify.length) {
      await createActivityNotification({
        workspaceId, actorId: String(actor.id),
        baseRecipientIds: toNotify,
        module: 'task', entityId: String(task._id),
        event: 'task_assigned',
        title: `Assigned: ${task.key}`,
        message: `${actorName} assigned you "${task.title}"`,
        link: `/dashboard/projects?openId=${project._id}&task=${task._id}`,
      });
    }

    const out = task.toObject();
    await hydrateTaskPeople([out]);
    res.json({ task: out, leaveWarning });
  } catch (err: any) {
    fail(res, err, '[tasks/assign]');
  }
}

/** Approved leave covering a date — reuses the Leave module rather than duplicating it. */
async function checkLeaveConflict(workspaceId: string, memberId: any, date: Date): Promise<string | null> {
  try {
    const LeaveRequest = mongoose.model('LeaveRequest');
    const clash = await LeaveRequest.findOne({
      requestedBy: memberId,
      status: 'approved',
      startDate: { $lte: date },
      endDate:   { $gte: date },
    }).select('startDate endDate').lean();
    if (!clash) return null;
    return `Heads up — the assignee is on approved leave on this due date.`;
  } catch {
    return null;
  }
}

export async function scheduleTask(req: Request, res: Response): Promise<void> {
  try {
    const { startDate, dueDate } = req.body ?? {};
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }
    if (startDate !== undefined) task.startDate = startDate ? new Date(startDate) : null;
    if (dueDate   !== undefined) task.dueDate   = dueDate   ? new Date(dueDate)   : null;

    if (task.startDate && task.dueDate && task.startDate > task.dueDate) {
      res.status(422).json({ message: 'startDate cannot be after dueDate' }); return;
    }

    const actor = currentActor(req);
    pushActivity(task, { text: `Dates changed on ${fmtDateTime(new Date())}`, actor: await resolveActorName(actor.id, actor.model), type: 'scheduled' });
    await task.save();
    res.json({ task: task.toObject() });
  } catch (err: any) {
    fail(res, err, '[tasks/schedule]');
  }
}

// ─── BULK ───────────────────────────────────────────────────────────────────

/** Per-id results rather than failing the whole batch on one bad id. */
export async function bulkUpdateTasks(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { taskIds, set } = req.body ?? {};
    if (!Array.isArray(taskIds) || !taskIds.length) {
      res.status(400).json({ message: 'taskIds[] is required' }); return;
    }
    if (taskIds.length > 200) { res.status(400).json({ message: 'At most 200 tasks per bulk update' }); return; }
    if (!set || typeof set !== 'object') { res.status(400).json({ message: 'set{} is required' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const results: { taskId: string; ok: boolean; reason?: string }[] = [];
    const touchedProjects = new Set<string>();
    const touchedParents = new Set<string>();
    const scopes = new Map<string, SprintScope>(); // one per project, flushed at the end

    for (const id of taskIds) {
      try {
        const loaded = await loadTask(req, String(id));
        if (!loaded) { results.push({ taskId: String(id), ok: false, reason: 'Not found or not visible' }); continue; }
        const { task, project } = loaded;
        if (!(await canWriteProject(req, project, 'member'))) {
          results.push({ taskId: String(id), ok: false, reason: 'No write access' }); continue;
        }

        if (set.status) {
          const meta = statusMeta(project, set.status);
          if (!meta) { results.push({ taskId: String(id), ok: false, reason: `status "${set.status}" is not a column on ${project.key}` }); continue; }
          const column = (project.taskStatuses || []).find((s: any) => s.key === meta.key);
          if (column?.wipLimit && project.settings?.enforceWipLimit && !task.parentTaskId && task.status !== meta.key) {
            const inColumn = await wipColumnCount(project._id, meta.key, {
              sprintId: wipSprintScope(project, task.sprintId), excludeTaskId: task._id,
            });
            if (inColumn + 1 > column.wipLimit) {
              results.push({ taskId: String(id), ok: false, reason: `"${column.label}" is at its WIP limit (${column.wipLimit})` }); continue;
            }
          }
          const wasDone = task.statusCategory === 'done';
          task.status = meta.key;
          task.statusCategory = meta.category as any;
          // Same side effects as a board drag: entering done stamps
          // completedAt (once) and zeroes the remaining estimate.
          if (meta.category !== 'done') task.completedAt = null;
          else if (!wasDone) { task.completedAt = new Date(); task.remainingEstimate = 0 as any; }
          if (task.parentTaskId) touchedParents.add(String(task.parentTaskId));
        }
        if (set.priority) {
          if (!TASK_PRIORITIES.includes(set.priority)) { results.push({ taskId: String(id), ok: false, reason: 'Invalid priority' }); continue; }
          task.priority = set.priority;
        }
        if ('assigneeId' in set) {
          const a = set.assigneeId ? await resolvePerson(workspaceId, set.assigneeId, set.assigneeModel) : null;
          if (set.assigneeId && !a) { results.push({ taskId: String(id), ok: false, reason: 'Assignee not found in this workspace' }); continue; }
          if (a && task.teamId && !(await assigneeAllowedInTeam(workspaceId, task.teamId, a))) {
            results.push({ taskId: String(id), ok: false, reason: `${task.key}: that person is not in the task's team` }); continue;
          }
          setTaskPeople(task, a, []);
        }
        if ('milestoneId' in set) {
          if (set.milestoneId && !(await Milestone.exists({ _id: set.milestoneId, projectId: project._id, isDeleted: false }))) {
            results.push({ taskId: String(id), ok: false, reason: 'Milestone not found in this project' }); continue;
          }
          task.milestoneId = set.milestoneId || null;
        }
        if (Array.isArray(set.addLabels))    task.labels = [...new Set([...task.labels, ...set.addLabels])];
        if (Array.isArray(set.removeLabels)) task.labels = task.labels.filter((l: string) => !set.removeLabels.includes(l));
        // Last, after every other check: the same rules as the scope endpoint
        // (this project's sprint, not completed, subtasks follow their parent,
        // changes to a running sprint recorded for the burndown).
        if ('sprintId' in set) {
          const key = String(project._id);
          if (!scopes.has(key)) scopes.set(key, new SprintScope(project._id, actorName));
          await scopes.get(key)!.move(task, set.sprintId || null);
        }

        pushActivity(task, { text: `Bulk updated on ${fmtDateTime(new Date())}`, actor: actorName, type: 'updated' });
        await task.save();
        await syncAutoTimer(task._id);
        touchedProjects.add(String(project._id));
        results.push({ taskId: String(id), ok: true });
      } catch (e: any) {
        results.push({ taskId: String(id), ok: false, reason: e?.message || 'Failed' });
      }
    }

    for (const s of scopes.values()) await s.flush();
    for (const p of touchedParents) await refreshSubtaskCounters(p);
    for (const pid of touchedProjects) await refreshProjectProgress(pid);

    const okCount = results.filter((r) => r.ok).length;
    res.json({ results, updated: okCount, failed: results.length - okCount });
  } catch (err: any) {
    fail(res, err, '[tasks/bulk]');
  }
}

// ─── HIERARCHY ──────────────────────────────────────────────────────────────

export async function createSubtask(req: Request, res: Response): Promise<void> {
  try {
    // Scoped to the caller's workspace, and a malformed id is a 404 rather
    // than an unhandled CastError.
    const id = String(req.params.id);
    const parent = mongoose.isValidObjectId(id)
      ? await Task.findOne({ _id: id, workspaceId: (req as any).workspaceId, isDeleted: false }).select('projectId').lean()
      : null;
    if (!parent) { res.status(404).json({ message: 'Parent task not found' }); return; }
    req.body = { ...(req.body ?? {}), parentTaskId: id, type: req.body?.type || 'subtask', projectId: String(parent.projectId) };
  } catch (err: any) {
    fail(res, err, '[tasks/createSubtask]');
    return;
  }
  return createTask(req, res);
}

/**
 * Promote a subtask to a task, demote a task to a subtask, or re-parent under
 * a different epic — keeping comments, time logs and history. People
 * restructure constantly; forcing delete-and-recreate loses the thread.
 */
export async function changeTaskParent(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { parentTaskId, type } = req.body ?? {};

    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }
    if (parentTaskId && String(parentTaskId) === String(task._id)) {
      res.status(422).json({ message: 'A task cannot be its own parent' }); return;
    }

    // Promoting a subtask needs a type it is allowed to hold at the new level.
    const nextType: TaskType = (type as TaskType) || (parentTaskId ? task.type : (task.type === 'subtask' ? 'task' : task.type));
    if (!TASK_TYPES.includes(nextType)) {
      res.status(400).json({ message: `type must be one of: ${TASK_TYPES.join(', ')}` }); return;
    }

    if (nextType !== task.type && !isTaskTypeAllowed(project.template, nextType)) {
      res.status(422).json({ message: typeNotAllowedMessage(nextType), code: 'TYPE_NOT_ALLOWED' }); return;
    }

    const err = await validateHierarchy(nextType, parentTaskId ?? null, workspaceId);
    if (err) { res.status(422).json({ message: err }); return; }

    if (parentTaskId) {
      const parent = await Task.findOne({ _id: parentTaskId, workspaceId, isDeleted: false }).select('projectId sprintId teamId').lean();
      if (!parent) { res.status(404).json({ message: 'Parent task not found' }); return; }
      if (String(parent.projectId) !== String(task.projectId)) {
        res.status(422).json({ message: 'Parent must be in the same project' }); return;
      }
      if (nextType === 'subtask') task.sprintId = parent.sprintId ?? null;
    }

    const oldParent = task.parentTaskId;
    task.parentTaskId = parentTaskId ?? null;
    task.type = nextType;

    const actor = currentActor(req);
    pushActivity(task, {
      text: parentTaskId ? `Re-parented on ${fmtDateTime(new Date())}` : `Promoted to a top-level ${nextType} on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'reparented',
    });
    await task.save();

    await refreshSubtaskCounters(oldParent);
    await refreshSubtaskCounters(task.parentTaskId);
    await refreshProjectProgress(project._id);

    res.json({ task: task.toObject() });
  } catch (err: any) {
    fail(res, err, '[tasks/changeParent]');
  }
}

/**
 * Move a task to another project.
 *
 * The task is RE-KEYED — a key that says WEB- while living in project APP
 * lies about where it is. The old key goes into `previousKeys` so every shared
 * link, comment reference and bookmark still resolves. Subtasks move with it,
 * and the sprint is cleared because sprints belong to the old project.
 */
export async function moveTaskToProject(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { projectId, status, teamId } = req.body ?? {};
    if (!projectId) { res.status(400).json({ message: 'projectId is required' }); return; }

    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project: sourceProject } = loaded;

    if (String(task.projectId) === String(projectId)) {
      res.status(422).json({ message: 'That task is already in this project' }); return;
    }
    if (task.parentTaskId) {
      res.status(422).json({ message: 'Move the parent task instead — subtasks travel with their parent' }); return;
    }

    const target = await requireVisibleProject(req, res, projectId);
    if (!target) return;
    if (!(await canWriteProject(req, sourceProject, 'member')) || !(await canWriteProject(req, target, 'member'))) {
      res.status(403).json({ message: 'You need write access to both projects' }); return;
    }

    const meta = status ? statusMeta(target, status) : firstStatus(target, task.statusCategory);
    if (!meta) { res.status(400).json({ message: `status "${status}" is not a column on the target project` }); return; }

    // Team on the target: the one asked for, else the task's own team if the
    // target project has it, else none.
    const wanted = teamId || (projectTeam(target, task.teamId) ? task.teamId : null);
    const choice = resolveTeamChoice(target, wanted);
    if (!choice.ok) { res.status(choice.status).json({ message: choice.message, code: 'TEAM_REQUIRED' }); return; }
    const newTeam: any = choice.team;
    const teamChanged = String(newTeam?.teamId ?? '') !== String(task.teamId ?? '');

    // Everything under it travels with it — children AND grandchildren (an
    // epic's stories have subtasks of their own). Only direct children used to
    // move, stranding grandchildren under a parent in another project.
    const subtasks: any[] = [];
    let frontier: any[] = [task._id];
    for (let depth = 0; frontier.length && depth < 5; depth++) {
      const level = await Task.find({ parentTaskId: { $in: frontier }, isDeleted: false });
      subtasks.push(...level);
      frontier = level.map((s) => s._id);
    }

    // A Standard project can't hold stories or epics - say so before anything is re-keyed.
    const misfit = [task, ...subtasks].find((t: any) => !isTaskTypeAllowed(target.template, t.type));
    if (misfit) {
      res.status(422).json({
        message: `${misfit.key} is a ${misfit.type}, which isn't available in a Standard project. Change its type to Task or Bug first, or move it to a Software project.`,
        code: 'TYPE_NOT_ALLOWED',
      });
      return;
    }

    const oldKey = task.key;
    const newKey = await allocateTaskKey(target._id, newTeam?.teamId);
    task.previousKeys = [...new Set([...task.previousKeys, oldKey])];
    task.key = newKey;
    task.projectId = target._id;
    task.teamId = newTeam?.teamId ?? null;
    // Their old team's people may not be on the new one.
    if (newTeam && teamChanged) await dropMainIfNotOnTeam(workspaceId, newTeam.teamId, task);
    task.status = meta.key;
    task.statusCategory = meta.category as any;
    const oldSprintId = task.sprintId;
    task.sprintId = null;      // sprints belong to the old project
    task.milestoneId = null;   // so do milestones
    task.order = await rankAtEnd(target._id);

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    if (oldSprintId) {
      // Leaving a running sprint is scope removed, like any other way out.
      const scope = new SprintScope(sourceProject._id, actorName);
      const sp = await scope.sprint(oldSprintId);
      const inSprint = subtasks.filter((s) => String(s.sprintId) === String(oldSprintId)).map((s) => s.toObject());
      await scope.record(sp, { _id: task._id, key: oldKey }, 'removed', scopeTotals([task.toObject(), ...inSprint]));
      await scope.flush();
    }
    pushActivity(task, {
      text: `Moved from ${sourceProject.key} to ${target.key} on ${fmtDateTime(new Date())} — ${oldKey} is now ${newKey}`,
      actor: actorName, type: 'moved_project',
    });
    await task.save();

    for (const sub of subtasks) {
      const subOld = sub.key;
      sub.previousKeys = [...new Set([...sub.previousKeys, subOld])];
      sub.key = await allocateTaskKey(target._id, newTeam?.teamId);
      sub.projectId = target._id;
      sub.teamId = newTeam?.teamId ?? null;
      if (newTeam && teamChanged) await dropMainIfNotOnTeam(workspaceId, newTeam.teamId, sub);
      // Each keeps its own progress: a finished subtask stays finished.
      const subMeta = firstStatus(target, sub.statusCategory);
      sub.status = subMeta.key;
      sub.statusCategory = subMeta.category as any;
      sub.sprintId = null;
      sub.milestoneId = null;
      sub.order = await rankAtEnd(target._id);
      pushActivity(sub, { text: `Moved with parent to ${target.key} on ${fmtDateTime(new Date())}`, actor: actorName, type: 'moved_project' });
      await sub.save();
    }

    await refreshProjectProgress(sourceProject._id);
    await refreshProjectProgress(target._id);
    // New project and column: close the old entry, and start a new one if the column runs the clock.
    await syncAutoTimers([task._id, ...subtasks.map((s: any) => s._id)]);

    res.json({
      task: task.toObject(),
      subtasksMoved: subtasks.length,
      previousKey: oldKey,
      note: `${oldKey} still resolves — it is kept in previousKeys.`,
    });
  } catch (err: any) {
    fail(res, err, '[tasks/moveProject]');
  }
}

/**
 * Set which team does a task (null/"" = no team). It is just a field: the key,
 * the sprint and where the task shows up don't change. Subtasks that were on the
 * old team follow it. If the task's MAIN person isn't on the new team they are
 * cleared (the others stay) - pick a new main person afterwards.
 */
export async function changeTaskTeam(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { teamId } = req.body ?? {};

    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }
    let newTeam: any = null;
    if (teamId) {
      if (!projectHasTeams(project)) { res.status(422).json({ message: 'This project has no teams' }); return; }
      newTeam = projectTeam(project, teamId);
      if (!newTeam) { res.status(400).json({ message: 'That team is not on this project' }); return; }
    }
    if (String(task.teamId ?? '') === String(newTeam?.teamId ?? '')) {
      res.status(422).json({ message: 'That task is already in this team' }); return;
    }

    const subtasks: any[] = [];
    let frontier: any[] = [task._id];
    for (let depth = 0; frontier.length && depth < 5; depth++) {
      const level = await Task.find({ parentTaskId: { $in: frontier }, isDeleted: false });
      subtasks.push(...level);
      frontier = level.map((s) => s._id);
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const oldTeamId = task.teamId ? String(task.teamId) : '';
    const oldTeam = projectTeam(project, task.teamId);
    const mainBefore = task.assigneeId ? String(task.assigneeId) : '';

    task.teamId = (newTeam?.teamId ?? null) as any;
    await dropMainIfNotOnTeam(workspaceId, newTeam?.teamId, task);
    pushActivity(task, {
      text: `Team changed from ${oldTeam?.key ?? 'none'} to ${newTeam?.key ?? 'none'} on ${fmtDateTime(new Date())}`,
      actor: actorName, type: 'moved_team',
    });
    await task.save();

    let followed = 0;
    for (const sub of subtasks) {
      if (String(sub.teamId ?? '') !== oldTeamId) continue;
      sub.teamId = (newTeam?.teamId ?? null) as any;
      await dropMainIfNotOnTeam(workspaceId, newTeam?.teamId, sub);
      pushActivity(sub, { text: `Team changed with its parent on ${fmtDateTime(new Date())}`, actor: actorName, type: 'moved_team' });
      await sub.save();
      followed++;
    }

    await syncAutoTimers([task._id, ...subtasks.map((s: any) => s._id)]);   // the team change may have cleared the assignee

    const out = task.toObject();
    await hydrateTaskPeople([out]);
    res.json({ task: out, subtasksMoved: followed, mainCleared: !!mainBefore && !task.assigneeId, previousKey: null });
  } catch (err: any) {
    fail(res, err, '[tasks/changeTeam]');
  }
}

/** Clone — how recurring work gets handled without a full recurrence engine. */
export async function cloneTask(req: Request, res: Response): Promise<void> {
  try {
    const { includeSubtasks = true, includeChecklist = true, title } = req.body ?? {};
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);

    const subs = includeSubtasks ? await Task.find({ parentTaskId: task._id, isDeleted: false }).lean() : [];
    const workspaceId = (req as any).workspaceId;
    const activeCount = await Task.countDocuments({ workspaceId, isDeleted: false, statusCategory: { $ne: 'done' } });
    await assertTaskQuota(workspaceId, activeCount + subs.length);

    // A clone is new work: a finished task's copy starts in the first To do
    // column, and it can't join a completed sprint. A cloned subtask follows
    // its parent's sprint like any subtask.
    const scope = new SprintScope(project._id, actorName);
    const srcSprint = task.sprintId ? await scope.sprint(task.sprintId) : null;
    // An epic spans sprints, so its copy (and the stories cloned under it) starts in the backlog.
    const cloneSprintId = task.type === 'epic'
      ? null
      : task.parentTaskId
        ? task.sprintId ?? null
        : (srcSprint && srcSprint.status !== 'completed' ? srcSprint._id : null);
    const freshStatus = (src: any) => (src.statusCategory === 'done'
      ? firstStatus(project, 'todo')
      : { key: src.status, category: src.statusCategory });

    const makeCopy = async (src: any, parentId: any) => {
      const key = await allocateTaskKey(project._id, src.teamId);
      return Task.create({
        workspaceId: src.workspaceId,
        projectId: src.projectId,
        teamId: src.teamId ?? null,
        key,
        title: parentId ? src.title : (title || `${src.title} (copy)`),
        description: src.description,
        type: src.type,
        status: freshStatus(src).key,
        statusCategory: freshStatus(src).category,
        priority: src.priority,
        assigneeId: src.assigneeId,
        assigneeModel: src.assigneeModel,
        assignees: (src.assignees || []).map((a: any) => ({ memberId: a.memberId, memberModel: a.memberModel })),
        reporterId: actor.id,
        reporterModel: actor.model,
        parentTaskId: parentId,
        sprintId: cloneSprintId,
        milestoneId: src.milestoneId,
        order: await rankAtEnd(project._id),
        startDate: src.startDate,
        dueDate: src.dueDate,
        estimateHours: src.estimateHours,
        remainingEstimate: src.estimateHours,
        storyPoints: src.storyPoints,
        labels: [...src.labels],
        // Copied unticked — a clone is new work, not finished work.
        checklist: includeChecklist ? src.checklist.map((c: any) => ({ text: c.text, done: false })) : [],
        activity: [{ at: new Date(), text: `Cloned from ${src.key} on ${fmtDateTime(new Date())}`, actor: actorName, type: 'cloned' }],
      });
    };

    const clone = await makeCopy(task, task.parentTaskId ?? null);

    const copies: any[] = [];
    for (const s of subs) copies.push(await makeCopy(s, clone._id));
    const subCount = copies.length;

    // Joining a running sprint is scope added, like any other way in.
    if (!task.parentTaskId && srcSprint && cloneSprintId) {
      await scope.record(srcSprint, clone, 'added', scopeTotals([clone.toObject(), ...copies.map((c) => c.toObject())]));
      await scope.flush();
    }

    await refreshSubtaskCounters(clone._id);
    await refreshSubtaskCounters(task.parentTaskId);
    await refreshProjectProgress(project._id);

    res.status(201).json({ task: clone.toObject(), subtasksCloned: subCount });
  } catch (err: any) {
    fail(res, err, '[tasks/clone]');
  }
}

// ─── LINKS ──────────────────────────────────────────────────────────────────

/** Both directions in one payload, with the inverse label rendered on the target side. */
async function buildLinkPayload(req: Request, taskId: any) {
  const workspaceId = (req as any).workspaceId;
  const [asSource, asTarget] = await Promise.all([
    TaskLink.find({ sourceTaskId: taskId, isDeleted: false }).lean(),
    TaskLink.find({ targetTaskId: taskId, isDeleted: false }).lean(),
  ]);

  const otherIds = [
    ...asSource.map((l) => l.targetTaskId),
    ...asTarget.map((l) => l.sourceTaskId),
  ];
  const others = await Task.find({ _id: { $in: otherIds }, isDeleted: false })
    .select('key title status statusCategory projectId type').lean();
  const byId = new Map(others.map((t) => [String(t._id), t]));

  // A link must never leak a task title across a visibility boundary — a task
  // in a project the reader can't see comes back as a stub, not a title.
  const visibleFilter = await getProjectAccessFilter(req, workspaceId);
  const visibleProjects = await Project.find(visibleFilter).select('_id name key').lean();
  const visible = new Map(visibleProjects.map((p) => [String(p._id), p]));

  const shape = (link: any, otherId: any, label: string) => {
    const other = byId.get(String(otherId));
    if (!other) return null;
    const proj = visible.get(String(other.projectId));
    if (!proj) {
      return { linkId: link._id, label, restricted: true, projectName: null };
    }
    return {
      linkId: link._id,
      label,
      task: { _id: other._id, key: other.key, title: other.title, status: other.status, statusCategory: other.statusCategory, type: other.type },
      project: { _id: proj._id, key: proj.key, name: proj.name },
    };
  };

  const items = [
    ...asSource.map((l) => shape(l, l.targetTaskId, LINK_LABEL[l.type as LinkType])),
    ...asTarget.map((l) => shape(l, l.sourceTaskId, LINK_INVERSE[l.type as LinkType])),
  ].filter(Boolean) as any[];

  const grouped: Record<string, any[]> = {};
  for (const item of items) (grouped[item.label] ||= []).push(item);
  return grouped;
}

export async function listTaskLinks(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    res.json({ links: await buildLinkPayload(req, loaded.task._id) });
  } catch (err: any) {
    fail(res, err, '[tasks/links/list]');
  }
}

export async function createTaskLink(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { target, type } = req.body ?? {};

    if (!target) { res.status(400).json({ message: 'target is required (a task id or key like WEB-142)' }); return; }
    if (!LINK_TYPES.includes(type)) {
      res.status(400).json({ message: `type must be one of: ${LINK_TYPES.join(', ')}` }); return;
    }

    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    // People link by key, so accept WEB-142 as readily as an ObjectId.
    const targetId = await resolveTaskRef(workspaceId, String(target));
    if (!targetId) { res.status(404).json({ message: `No task matching "${target}" in this workspace` }); return; }
    if (String(targetId) === String(task._id)) {
      res.status(422).json({ message: 'A task cannot be linked to itself' }); return;
    }

    const existing = await TaskLink.findOne({
      sourceTaskId: task._id, targetTaskId: targetId, type, isDeleted: false,
    }).lean();
    if (existing) { res.status(409).json({ message: 'That link already exists' }); return; }

    // A blocks B while B blocks A is a deadlock, not a valid graph.
    const contradiction = await TaskLink.findOne({
      sourceTaskId: targetId, targetTaskId: task._id, type, isDeleted: false,
    }).lean();
    if (contradiction) {
      res.status(409).json({ message: `The reverse link already exists — that pair would contradict itself` });
      return;
    }

    // Cycle detection on 'blocks' ONLY. A blocking cycle breaks Gantt
    // scheduling and is worth the traversal; relates_to cycles are harmless
    // and common, so don't pay to prevent them.
    if (type === 'blocks') {
      const cycle = await hasBlockingCycle(workspaceId, String(task._id), String(targetId));
      if (cycle) {
        res.status(409).json({ message: 'That link would create a circular blocking chain', code: 'BLOCK_CYCLE' });
        return;
      }
    }

    const actor = currentActor(req);
    const link = await TaskLink.create({
      workspaceId,
      sourceTaskId: task._id,
      targetTaskId: targetId,
      type,
      createdBy: actor.id,
      createdByModel: actor.model,
    });

    const targetTask = await Task.findById(targetId).select('key').lean();
    pushActivity(task, {
      text: `Linked: ${LINK_LABEL[type as LinkType]} ${targetTask?.key} on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'linked',
    });
    await task.save();

    res.status(201).json({ link, links: await buildLinkPayload(req, task._id) });
  } catch (err: any) {
    fail(res, err, '[tasks/links/create]');
  }
}

/** Walk the blocks-graph forward from `to`; if we reach `from`, adding from→to closes a cycle. */
async function hasBlockingCycle(workspaceId: string, fromId: string, toId: string): Promise<boolean> {
  const seen = new Set<string>([toId]);
  let frontier = [toId];
  for (let depth = 0; depth < 50 && frontier.length; depth++) {
    const links = await TaskLink.find({
      workspaceId, isDeleted: false, type: 'blocks', sourceTaskId: { $in: frontier },
    }).select('targetTaskId').lean();
    const next: string[] = [];
    for (const l of links) {
      const id = String(l.targetTaskId);
      if (id === fromId) return true;
      if (!seen.has(id)) { seen.add(id); next.push(id); }
    }
    frontier = next;
  }
  return false;
}

export async function deleteTaskLink(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    if (!(await canWriteProject(req, loaded.project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const link = await TaskLink.findOne({ _id: req.params.linkId, isDeleted: false });
    if (!link) { res.status(404).json({ message: 'Link not found' }); return; }
    if (String(link.sourceTaskId) !== String(loaded.task._id) && String(link.targetTaskId) !== String(loaded.task._id)) {
      res.status(404).json({ message: 'That link does not belong to this task' }); return;
    }

    link.isDeleted = true;
    link.deletedAt = new Date();
    await link.save();

    res.json({ message: 'Link removed', links: await buildLinkPayload(req, loaded.task._id) });
  } catch (err: any) {
    fail(res, err, '[tasks/links/delete]');
  }
}

// ─── RELATED CRM RECORDS ────────────────────────────────────────────────────

/**
 * Kept separate from TaskLink on purpose: cycle detection, inverse labels and
 * blocking semantics are all meaningless for a Lead. This is the link that
 * makes the module part of a CRM rather than a Trello board bolted onto one.
 */
export async function addRelatedRecord(req: Request, res: Response): Promise<void> {
  try {
    const { module, entityId } = req.body ?? {};
    if (!RELATED_MODULES.includes(module)) {
      res.status(400).json({ message: `module must be one of: ${RELATED_MODULES.join(', ')}` }); return;
    }
    if (!entityId || !mongoose.isValidObjectId(entityId)) {
      res.status(400).json({ message: 'entityId must be a valid id' }); return;
    }

    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const already = task.relatedRecords.some((r: any) => r.module === module && String(r.entityId) === String(entityId));
    if (already) { res.status(409).json({ message: 'That record is already linked' }); return; }

    task.relatedRecords.push({ module, entityId, addedAt: new Date() } as any);
    const actor = currentActor(req);
    pushActivity(task, { text: `Linked to a ${module} on ${fmtDateTime(new Date())}`, actor: await resolveActorName(actor.id, actor.model), type: 'related_added' });
    await task.save();

    res.status(201).json({ relatedRecords: task.relatedRecords, updatedAt: task.updatedAt });
  } catch (err: any) {
    fail(res, err, '[tasks/related/add]');
  }
}

export async function removeRelatedRecord(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const before = task.relatedRecords.length;
    task.relatedRecords = task.relatedRecords.filter((r: any) => String(r.entityId) !== String(req.params.recordId)) as any;
    if (task.relatedRecords.length === before) { res.status(404).json({ message: 'That record is not linked to this task' }); return; }

    await task.save();
    res.json({ relatedRecords: task.relatedRecords, updatedAt: task.updatedAt });
  } catch (err: any) {
    fail(res, err, '[tasks/related/remove]');
  }
}

// ─── CHECKLIST ──────────────────────────────────────────────────────────────

export async function addChecklistItem(req: Request, res: Response): Promise<void> {
  try {
    const { text } = req.body ?? {};
    if (!text || !String(text).trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    if (!(await canWriteProject(req, loaded.project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    loaded.task.checklist.push({ text: String(text).trim(), done: false } as any);
    await loaded.task.save();
    res.status(201).json({ checklist: loaded.task.checklist, updatedAt: loaded.task.updatedAt });
  } catch (err: any) {
    fail(res, err, '[tasks/checklist/add]');
  }
}

export async function updateChecklistItem(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    if (!(await canWriteProject(req, loaded.project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const item = loaded.task.checklist.id(req.params.itemId);
    if (!item) { res.status(404).json({ message: 'Checklist item not found' }); return; }

    if (typeof req.body?.done === 'boolean') {
      item.done = req.body.done;
      item.doneAt = req.body.done ? new Date() : null;
    }
    if (req.body?.text) item.text = String(req.body.text).trim();

    await loaded.task.save();
    res.json({ checklist: loaded.task.checklist, updatedAt: loaded.task.updatedAt });
  } catch (err: any) {
    fail(res, err, '[tasks/checklist/update]');
  }
}

export async function deleteChecklistItem(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    if (!(await canWriteProject(req, loaded.project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }
    const item = loaded.task.checklist.id(req.params.itemId);
    if (!item) { res.status(404).json({ message: 'Checklist item not found' }); return; }
    item.deleteOne();
    await loaded.task.save();
    res.json({ checklist: loaded.task.checklist, updatedAt: loaded.task.updatedAt });
  } catch (err: any) {
    fail(res, err, '[tasks/checklist/delete]');
  }
}

// ─── ACTIVITY / DELETE / RESTORE ────────────────────────────────────────────

export async function addTaskActivity(req: Request, res: Response): Promise<void> {
  try {
    const { text, type } = req.body ?? {};
    if (!text || !String(text).trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    if (!(await canWriteProject(req, loaded.project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const actor = currentActor(req);
    pushActivity(loaded.task, { text: String(text).trim(), actor: await resolveActorName(actor.id, actor.model), type: type || 'note' });
    await loaded.task.save();
    res.status(201).json({ activity: loaded.task.activity.slice(0, 20), updatedAt: loaded.task.updatedAt });
  } catch (err: any) {
    fail(res, err, '[tasks/activity]');
  }
}

export async function deleteTask(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadTask(req, String(req.params.id));
    if (!loaded) { res.status(404).json({ message: 'Task not found' }); return; }
    const { task, project } = loaded;
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const now = new Date();
    task.isDeleted = true;
    task.deletedAt = now;
    await task.save();

    // Subtasks cascade; links on both sides go with them.
    const subIds = (await Task.find({ parentTaskId: task._id, isDeleted: false }).select('_id').lean()).map((t) => t._id);
    if (subIds.length) await Task.updateMany({ _id: { $in: subIds } }, { isDeleted: true, deletedAt: now });

    const allIds = [task._id, ...subIds];
    await TaskLink.updateMany(
      { $or: [{ sourceTaskId: { $in: allIds } }, { targetTaskId: { $in: allIds } }], isDeleted: false },
      { isDeleted: true, deletedAt: now },
    );
    await syncAutoTimers(allIds);   // a deleted task can't keep a clock running

    await refreshSubtaskCounters(task.parentTaskId);
    await refreshProjectProgress(project._id);

    res.json({ message: 'Task moved to trash', taskId: task._id, subtasksDeleted: subIds.length });
  } catch (err: any) {
    fail(res, err, '[tasks/delete]');
  }
}

export async function restoreTask(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const task = await Task.findOne({ _id: req.params.id, workspaceId, isDeleted: true });
    if (!task) { res.status(404).json({ message: 'No deleted task with that id' }); return; }

    const project = await findVisibleProject(req, workspaceId, String(task.projectId));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    // A restored subtask whose parent is gone would be invisible on every
    // board — promote it to top level rather than orphaning it.
    let promoted = false;
    if (task.parentTaskId) {
      const parent = await Task.findOne({ _id: task.parentTaskId, isDeleted: false }).select('_id').lean();
      if (!parent) {
        task.parentTaskId = null;
        if (task.type === 'subtask') task.type = 'task';
        promoted = true;
      }
    }

    task.isDeleted = false;
    task.deletedAt = null;

    const actor = currentActor(req);
    pushActivity(task, { text: `Restored from trash on ${fmtDateTime(new Date())}`, actor: await resolveActorName(actor.id, actor.model), type: 'restored' });
    await task.save();

    await Task.updateMany({ parentTaskId: task._id, isDeleted: true }, { isDeleted: false, deletedAt: null });
    await refreshSubtaskCounters(task._id);
    await refreshSubtaskCounters(task.parentTaskId);
    await refreshProjectProgress(project._id);

    res.json({
      task: task.toObject(),
      note: promoted ? 'Its parent no longer exists, so it was promoted to a top-level task.' : undefined,
    });
  } catch (err: any) {
    fail(res, err, '[tasks/restore]');
  }
}

export async function listTrashedTasks(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const filter: Record<string, any> = { workspaceId, isDeleted: true };

    // Only trash from projects the caller can see — otherwise deleted task
    // titles leak out of "members only" projects.
    const visible = await Project.find(await getProjectAccessFilter(req, workspaceId)).select('_id').lean();
    const visibleIds = visible.map((p: any) => String(p._id));
    if (req.query.projectId) {
      if (!visibleIds.includes(String(req.query.projectId))) { res.json({ tasks: [], total: 0 }); return; }
      filter.projectId = req.query.projectId;
    } else {
      filter.projectId = { $in: visible.map((p: any) => p._id) };
    }

    const tasks = await Task.find(filter).select('key title type status deletedAt projectId').sort({ deletedAt: -1 }).limit(200).lean();
    res.json({ tasks, total: tasks.length });
  } catch (err: any) {
    fail(res, err, '[tasks/trash]');
  }
}