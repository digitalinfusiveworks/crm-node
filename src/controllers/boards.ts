import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Task, { TASK_PRIORITIES } from '../models/Task';
import Sprint from '../models/Sprint';
import Milestone from '../models/Milestone';
import TaskLink from '../models/TaskLink';
import { sendErrorResponse } from '../utils/errorResponse';
import { findVisibleProject, canWriteProject } from '../utils/projectVisibility';
import { buildTaskFilter, FilterError, bool, csv, validateTaskFilterValues } from '../services/taskFilters';
import { hydrateTaskPeople, wipColumnCount, PROGRESS_ITEMS } from '../services/projectHelpers';
import { scopeTotals, scopeTotalsWhere, SCOPE_FIELDS } from '../services/sprintScope';
import { castFilter } from '../utils/mongoCast';
import { startOfISTDay } from '../utils/istDate';
import TimeLog from '../models/TimeLog';
import { between } from '../utils/lexoRank';

/**
 * Rows strictly after an opaque "order|_id" board cursor. Ties on order are
 * broken by _id, so a page boundary between two equal ranks can't skip a card.
 * A bare order (no "|") is accepted too.
 */
function afterCursor(cursor: string): Record<string, any> {
  const [order, id] = cursor.split('|');
  if (id && mongoose.isValidObjectId(id)) {
    return { $or: [{ order: { $gt: order } }, { order, _id: { $gt: id } }] };
  }
  return { order: { $gt: order } };
}

function fail(res: Response, err: any, tag: string): void {
  if (err instanceof FilterError) { res.status(400).json({ message: err.message }); return; }
  sendErrorResponse(res, err, tag);
}

const SWIMLANE_VALUES = ['none', 'assignee', 'epic', 'story', 'priority'];

/**
 * The board endpoint — Kanban AND Scrum.
 *
 * They share columns and cards, which is why one endpoint serves both, but a
 * Scrum board is NOT a Kanban board with a filter: it's scoped to the active
 * sprint and carries a sprint header (goal, days remaining, committed vs
 * completed points, per-member load) that the Kanban board has no use for.
 * So `type` is explicit rather than inferred.
 */
export async function getBoard(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    // Pure param checks first — no reason to hit the database to discover the
    // caller asked for a board type that doesn't exist.
    const requested = req.query.type ? String(req.query.type) : null;
    if (requested && !['kanban', 'scrum'].includes(requested)) {
      res.status(400).json({ message: 'type must be "kanban" or "scrum"' }); return;
    }
    const requestedSwimlane = req.query.swimlane ? String(req.query.swimlane) : null;
    if (requestedSwimlane && !SWIMLANE_VALUES.includes(requestedSwimlane)) {
      res.status(400).json({ message: `swimlane must be one of: ${SWIMLANE_VALUES.join(', ')}` }); return;
    }
    // `type` on this endpoint is the BOARD type (kanban|scrum). Remove it before the
    // task-filter validator sees it (it would reject "kanban" as a task type), and
    // accept `taskType` as the task-type quick filter instead.
    delete (req.query as any).type;
    if (req.query.taskType) (req.query as any).type = String(req.query.taskType);
    validateTaskFilterValues(req);

    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const sprintsOn = !!project.settings?.enableSprints;

    let type = requested ?? (sprintsOn ? 'scrum' : 'kanban');
    if (type === 'scrum' && !sprintsOn) {
      res.status(422).json({
        message: 'Sprints are turned off for this project — use type=kanban, or enable sprints in project settings.',
        code: 'SPRINTS_DISABLED',
      });
      return;
    }

    const swimlane = requestedSwimlane || String(project.boardConfig?.defaultSwimlane || 'none');

    // ── Scrum: resolve the sprint ────────────────────────────────────────
    let sprint: any = null;
    if (type === 'scrum') {
      sprint = req.query.sprintId
        ? await Sprint.findOne({ _id: String(req.query.sprintId), projectId: project._id, isDeleted: false }).lean()
        : await Sprint.findOne({
            projectId: project._id, status: 'active', isDeleted: false,
          }).lean();

      if (!sprint) {
        // An empty board with a clear next step, not a 404 — the UI shows
        // "start a sprint".
        res.json({
          type: 'scrum',
          needsSprint: true,
          columns: [...(project.taskStatuses || [])]
            .sort((a: any, b: any) => a.order - b.order)
            .map((s: any) => ({ key: s.key, label: s.label, color: s.color, wipLimit: s.wipLimit ?? null, total: 0, items: [], nextCursor: null })),
          sprint: null,
          swimlanes: [],
        });
        return;
      }
    }

    // Every quick filter from the task list works here — these are the chips
    // above a real board.
    (req.query as any).projectId = String(project._id);
    const filter = await buildTaskFilter(req, workspaceId);
    if (type === 'scrum') filter.sprintId = sprint._id;

    // Top-level only unless asked otherwise: a 12-subtask task would flood
    // the column.
    // "Top-level" means "not a subtask". Filtering on parentTaskId = null hid
    // every story/task/bug that sits under an epic, because their parent is
    // the epic.
    if (!('parentTaskId' in filter) && !('type' in filter) && bool(req.query.includeSubtasks) !== true && swimlane !== 'story') {
      filter.type = { $ne: 'subtask' };
    }

    const limitPerColumn = Math.min(200, Math.max(1, parseInt(String(req.query.limitPerColumn ?? '50'), 10) || 50));

    // Load more for ONE column: ?column=<key>&cursor=<that column's nextCursor>.
    // Without these two params the per-column nextCursor had nothing to be
    // sent back to, so lazy-loading a column was impossible (§1.4).
    const onlyColumn = req.query.column ? String(req.query.column) : null;
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    if (cursor && !onlyColumn) throw new FilterError('cursor needs column — each column pages on its own');

    const columnDefs = [...(project.taskStatuses || [])]
      .sort((a: any, b: any) => a.order - b.order)
      .filter((c: any) => !onlyColumn || c.key === onlyColumn);
    if (onlyColumn && !columnDefs.length) throw new FilterError(`column "${onlyColumn}" is not a column on this project`);

    // WIP is judged the same way the drag check judges it: cards on this
    // board (the sprint on Scrum, everything on Kanban), ignoring quick filters.
    const wipSprint = type === 'scrum' ? sprint._id : undefined;

    const columns = await Promise.all(columnDefs.map(async (c: any) => {
      const colFilter: Record<string, any> = { ...filter, status: c.key };
      const pageFilter = cursor ? { ...colFilter, $and: [...(colFilter.$and || []), afterCursor(cursor)] } : colFilter;
      const [fetched, total, wipCount] = await Promise.all([
        Task.find(pageFilter).sort({ order: 1, _id: 1 }).limit(limitPerColumn + 1).lean(),
        Task.countDocuments(colFilter),
        c.wipLimit ? wipColumnCount(project._id, c.key, { sprintId: wipSprint }) : Promise.resolve(null),
      ]);
      const hasMore = fetched.length > limitPerColumn;
      const items = hasMore ? fetched.slice(0, limitPerColumn) : fetched;
      await hydrateTaskPeople(items);
      const last: any = items[items.length - 1];
      return {
        key: c.key,
        label: c.label,
        color: c.color,
        category: c.category,
        wipLimit: c.wipLimit ?? null,
        wipCount,
        wipBreached: c.wipLimit ? (wipCount ?? 0) > c.wipLimit : false,
        total,
        items,
        // Per-column paging. A single page/limit across the whole board would
        // let 200 cards in "Done" push "In Progress" off the first page.
        // Opaque: send it back as ?column=<key>&cursor=<nextCursor>.
        nextCursor: hasMore && last ? `${last.order}|${last._id}` : null,
      };
    }));

    if (onlyColumn) {
      // A load-more call: just the one column.
      res.json({ type, projectId: project._id, columns, enforceWipLimit: !!project.settings?.enforceWipLimit, limitPerColumn });
      return;
    }

    const swimlanes = swimlane === 'none' ? [] : await buildSwimlanes(project, filter, swimlane);

    let sprintBlock = null;
    if (sprint) {
      // Counted without double-counting parents and their subtasks, and
      // "tasks" are work items (subtasks are steps of one) — the same rule as
      // the snapshot, burndown and capacity, so the header agrees with them.
      const sprintTasks = await Task.find({ sprintId: sprint._id, isDeleted: false }).select(SCOPE_FIELDS).lean();
      const all = scopeTotals(sprintTasks);
      const done = scopeTotalsWhere(sprintTasks, (t) => t.statusCategory === 'done');
      const committed = [{ points: all.points, count: all.count }];
      const completed = [{ points: done.points, count: done.count }];
      const msLeft = new Date(sprint.endDate).getTime() - Date.now();
      sprintBlock = {
        _id: sprint._id,
        teamId: sprint.teamId ?? null,
        name: sprint.name,
        goal: sprint.goal,
        startDate: sprint.startDate,
        endDate: sprint.endDate,
        status: sprint.status,
        daysRemaining: Math.max(0, Math.ceil(msLeft / 86400000)),
        committedPoints: committed[0]?.points ?? 0,
        completedPoints: completed[0]?.points ?? 0,
        taskCount: committed[0]?.count ?? 0,
        doneCount: completed[0]?.count ?? 0,
        addedAfterStart: (sprint.scopeChanges || []).filter((c: any) => c.action === 'added').length,
      };
    }

    res.json({
      type,
      projectId: project._id,
      columns,
      swimlanes,
      swimlane,
      sprint: sprintBlock,
      enforceWipLimit: !!project.settings?.enforceWipLimit,
      limitPerColumn,
    });
  } catch (err: any) {
    fail(res, err, '[boards/get]');
  }
}

/** Swimlane buckets — returns lane definitions; cards are matched client-side by the lane key. */
async function buildSwimlanes(project: any, filter: Record<string, any>, swimlane: string) {
  if (swimlane === 'priority') {
    return [...TASK_PRIORITIES].reverse().map((p) => ({ key: p, label: p, field: 'priority' }));
  }
  if (swimlane === 'assignee') {
    const ids = await Task.distinct('assigneeId', filter);
    const lanes = ids.filter(Boolean).map((id: any) => ({ key: String(id), label: String(id), field: 'assigneeId' }));
    lanes.push({ key: 'unassigned', label: 'Unassigned', field: 'assigneeId' });
    return lanes;
  }
  if (swimlane === 'epic') {
    const epics = await Task.find({ projectId: project._id, type: 'epic', isDeleted: false }).select('key title').lean();
    const lanes = epics.map((e) => ({ key: String(e._id), label: `${e.key} ${e.title}`, field: 'parentTaskId' }));
    lanes.push({ key: 'none', label: 'No epic', field: 'parentTaskId' });
    return lanes;
  }
  // 'story' — subtasks grouped under their parent, the classic Scrum layout.
  const parents = await Task.find({ ...filter, parentTaskId: null }).select('key title').sort({ order: 1 }).limit(100).lean();
  return parents.map((p) => ({ key: String(p._id), label: `${p.key} ${p.title}`, field: 'parentTaskId' }));
}

/**
 * The ranked backlog.
 *
 * Cursor-paged, not page-paged: backlogs run to hundreds of items, people
 * scroll rather than jump to page 7, and a cursor survives someone else
 * re-ranking mid-scroll where offset pagination silently skips or repeats rows.
 */
export async function getBacklog(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    // The backlog groups by "epic" | "none", which the shared task-list
    // validator rejects (it only knows the list screen's groupings), so the
    // "Group the backlog by epic" checkbox returned a 400. groupBy is checked
    // below instead.
    validateTaskFilterValues({ query: { ...req.query, groupBy: undefined } } as any);
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    (req.query as any).projectId = String(project._id);
    const filter = await buildTaskFilter(req, workspaceId);

    filter.sprintId = null;
    // Done-but-never-sprinted tasks are noise in a planning view.
    filter.statusCategory = { $ne: 'done' };
    // Hide subtasks only. Stories under an epic must stay plannable.
    if (!('parentTaskId' in filter) && !('type' in filter) && bool(req.query.includeSubtasks) !== true) {
      filter.type = { $ne: 'subtask' };
    }
    // Epics never appear in the backlog: they span several sprints, so they can't
    // be planned. The backlog is for tasks, stories, bugs and subtasks; an epic is
    // opened from its children (the key in the task's breadcrumb). Because this is
    // in the filter, the item count, points and hours and the paging all leave epics out too.
    (filter.$and ||= []).push({ type: { $ne: 'epic' } });

    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    const pageFilter = cursor ? { ...filter, order: { $gt: cursor } } : filter;

    const [items, total, totals] = await Promise.all([
      Task.find(pageFilter).sort({ order: 1 }).limit(limit).lean(),
      Task.countDocuments(filter),
      // Totals for the FILTERED SET, not just the page — planning is
      // arithmetic, and a backlog that can't tell you what your selection adds
      // up to is decoration.
      // Cast first: aggregate() doesn't cast, and this filter carries string
      // ids from the request, so the totals used to match nothing and read 0.
      Task.aggregate([
        { $match: castFilter(Task, filter) },
        { $group: {
          _id: null,
          points: { $sum: { $ifNull: ['$storyPoints', 0] } },
          hours:  { $sum: { $ifNull: ['$estimateHours', 0] } },
        } },
      ]),
    ]);

    await hydrateTaskPeople(items);

    const groupBy = req.query.groupBy ? String(req.query.groupBy) : 'none';
    let grouped = null;
    if (groupBy === 'epic') {
      const epicIds = [...new Set(items.map((t: any) => t.parentTaskId).filter(Boolean).map(String))];
      const epics = await Task.find({ _id: { $in: epicIds } }).select('key title').lean();
      const byId = new Map(epics.map((e) => [String(e._id), e]));
      grouped = {} as Record<string, any>;
      for (const t of items as any[]) {
        const key = t.parentTaskId ? String(t.parentTaskId) : 'none';
        (grouped[key] ||= { epic: byId.get(key) || null, items: [] }).items.push(t);
      }
    } else if (groupBy !== 'none') {
      res.status(400).json({ message: 'groupBy must be "epic" or "none"' }); return;
    }

    res.json({
      items,
      grouped,
      total,
      totalPoints: totals[0]?.points ?? 0,
      totalEstimateHours: totals[0]?.hours ?? 0,
      nextCursor: items.length === limit ? items[items.length - 1].order : null,
      limit,
    });
  } catch (err: any) {
    fail(res, err, '[boards/backlog]');
  }
}

/**
 * Re-rank backlog items.
 *
 * Takes an ARRAY of task ids so dragging a multi-selection moves as one block,
 * which is how people actually groom a backlog.
 */
export async function rankBacklog(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { taskIds, beforeTaskId, afterTaskId } = req.body ?? {};

    if (!Array.isArray(taskIds) || !taskIds.length) {
      res.status(400).json({ message: 'taskIds[] is required' }); return;
    }
    if (taskIds.length > 200) { res.status(400).json({ message: 'At most 200 tasks per rank move' }); return; }

    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const [before, after] = await Promise.all([
      beforeTaskId ? Task.findOne({ _id: beforeTaskId, projectId: project._id }).select('order').lean() : null,
      afterTaskId  ? Task.findOne({ _id: afterTaskId,  projectId: project._id }).select('order').lean() : null,
    ]);

    // Walk the selection, each item slotting after the previous one, so the
    // block keeps its internal order.
    let cursor = before?.order ?? null;
    const ceiling = after?.order ?? null;
    const updated: { taskId: string; order: string }[] = [];

    for (const id of taskIds) {
      const task = await Task.findOne({ _id: id, projectId: project._id, isDeleted: false });
      if (!task) continue;
      const rank = between(cursor, ceiling);
      task.order = rank;
      await task.save();
      cursor = rank;
      updated.push({ taskId: String(task._id), order: rank });
    }

    res.json({ updated, moved: updated.length });
  } catch (err: any) {
    fail(res, err, '[boards/rank]');
  }
}

/**
 * One payload for the whole Gantt chart.
 *
 * `blocks` links become the dependency arrows — which is exactly why a general
 * link model cost nothing extra. v1 draws them and lets you drag dates; it
 * does NOT auto-reschedule downstream tasks or compute a critical path. That
 * is a separate project.
 */
export async function getGantt(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    validateTaskFilterValues(req);
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    (req.query as any).projectId = String(project._id);
    const filter = await buildTaskFilter(req, workspaceId);

    if (bool(req.query.includeCompleted) === false) filter.statusCategory = { $ne: 'done' };

    const all = await Task.find(filter).sort({ startDate: 1, order: 1 }).lean();
    await hydrateTaskPeople(all);

    // Tasks with no dates are returned separately rather than silently
    // dropped — otherwise users report "my tasks vanished from the timeline".
    const scheduled = all.filter((t: any) => t.startDate || t.dueDate);
    const undated   = all.filter((t: any) => !t.startDate && !t.dueDate);

    const ids = all.map((t: any) => t._id);
    const links = await TaskLink.find({
      workspaceId, type: 'blocks', isDeleted: false,
      sourceTaskId: { $in: ids }, targetTaskId: { $in: ids },
    }).select('sourceTaskId targetTaskId').lean();

    const [milestones, sprints] = await Promise.all([
      Milestone.find({ projectId: project._id, isDeleted: false }).sort({ dueDate: 1 }).lean(),
      Sprint.find({ projectId: project._id, isDeleted: false }).sort({ startDate: 1 }).lean(),
    ]);

    res.json({
      tasks: scheduled,
      undated,
      dependencies: links.map((l) => ({ from: l.sourceTaskId, to: l.targetTaskId, type: 'blocks' })),
      milestones,
      sprintBands: sprints.map((s) => ({ _id: s._id, name: s.name, startDate: s.startDate, endDate: s.endDate, status: s.status })),
      note: undated.length ? `${undated.length} task(s) have no dates and are listed separately rather than dropped.` : undefined,
    });
  } catch (err: any) {
    fail(res, err, '[boards/gantt]');
  }
}

/**
 * Project overview — the numbers that need tasks to exist.
 */
export async function getProjectOverview(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const base = { projectId: project._id, isDeleted: false };
    // Due dates are calendar days stored as UTC midnight: "overdue" means
    // before TODAY (IST), not before this instant — otherwise everything due
    // today reads as overdue from 05:30 IST. Same rule as My Tasks.
    const todayStart = startOfISTDay(new Date());

    const [byCategory, overdue, unassigned, blocked, effortRows, loggedAgg, milestones, activeSprint] = await Promise.all([
      // Counts and progress over work items (stories, tasks, bugs) — the definition the
      // project card uses (refreshProjectProgress), so the card and this tab agree.
      // Subtasks and epic containers are not counted.
      Task.aggregate([{ $match: { ...base, ...PROGRESS_ITEMS } }, { $group: { _id: '$statusCategory', count: { $sum: 1 } } }]),
      Task.countDocuments({ ...base, statusCategory: { $ne: 'done' }, dueDate: { $ne: null, $lt: todayStart } }),
      Task.countDocuments({ ...base, assigneeId: null, statusCategory: { $ne: 'done' } }),
      Task.countDocuments({ ...base, isBlocked: true }),
      Task.find(base).select(SCOPE_FIELDS).lean(),
      // Logged = every time entry on the project, general project time
      // included. Summing task.loggedHours counted subtask time twice (it's
      // also rolled into the parent) and missed project-level time entirely.
      TimeLog.aggregate([
        { $match: { projectId: project._id, isDeleted: false } },
        { $group: { _id: null, minutes: { $sum: { $ifNull: ['$durationMinutes', 0] } } } },
      ]),
      Milestone.find({ projectId: project._id, isDeleted: false, status: 'upcoming' }).sort({ dueDate: 1 }).limit(5).lean(),
      Sprint.findOne({ projectId: project._id, status: 'active', isDeleted: false }).lean(),
    ]);

    const counts: Record<string, number> = { todo: 0, in_progress: 0, done: 0 };
    for (const row of byCategory) counts[row._id] = row.count;
    const total = counts.todo + counts.in_progress + counts.done;

    // Estimates and points counted once each (a parent's own value covers its
    // subtasks'), so a broken-down task isn't counted twice.
    const totals = scopeTotals(effortRows);
    const estimate = totals.hours;
    const logged   = (loggedAgg[0]?.minutes ?? 0) / 60;

    res.json({
      taskCounts: { ...counts, total },
      progress: total ? Math.round((counts.done / total) * 100) : 0,
      overdue, unassigned, blocked,
      effort: {
        estimateHours: Math.round(estimate * 10) / 10,
        loggedHours: Math.round(logged * 10) / 10,
        // Estimate-vs-actual belongs on the overview, not buried in a report —
        // it's two numbers already cached.
        variancePct: estimate ? Math.round(((logged - estimate) / estimate) * 100) : null,
        storyPoints: totals.points,
      },
      budget: project.billing?.estimatedHours
        ? { estimatedHours: project.billing.estimatedHours, burnPct: Math.round((logged / project.billing.estimatedHours) * 100) }
        : null,
      upcomingMilestones: milestones,
      activeSprint: activeSprint ? { _id: activeSprint._id, name: activeSprint.name, endDate: activeSprint.endDate } : null,
      recentActivity: (project.activity || []).slice(0, 10),
    });
  } catch (err: any) {
    fail(res, err, '[boards/overview]');
  }
}