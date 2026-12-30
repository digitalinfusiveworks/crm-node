import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Sprint, { SPRINT_STATUSES } from '../models/Sprint';
import Task, { MID_LEVEL_TYPES } from '../models/Task';
import Project from '../models/Project';
import { sendErrorResponse } from '../utils/errorResponse';
import { findVisibleProject, canWriteProject } from '../utils/projectVisibility';
import {
  fmtDateTime, currentActor, resolveActorName, pushActivity,
  refreshProjectProgress, hydrateTaskPeople,
} from '../services/projectHelpers';
import { startOfISTDay, endOfISTDay, istDateKey, addDaysToDateKey, dateOnlyFromKey } from '../utils/istDate';
import { countedValues, scopeTotals, scopeTotalsWhere, isWorkItem, SCOPE_FIELDS, SprintScope, SprintScopeError } from '../services/sprintScope';
import { createActivityNotification } from '../services/notificationService';
import { inTransaction } from '../services/payments/tx';
import { isLegacySprintIndexError, dropLegacySprintIndex } from '../services/projectTeams';

/** Thrown inside the completion transaction when another request already closed the sprint. */
class SprintAlreadyClosedError extends Error {
  constructor() { super('Sprint is no longer active'); this.name = 'SprintAlreadyClosedError'; }
}

async function loadSprint(req: Request, sprintId: string): Promise<{ sprint: any; project: any } | null> {
  const workspaceId = (req as any).workspaceId;
  const sprint = await Sprint.findOne({ _id: sprintId, workspaceId, isDeleted: false });
  if (!sprint) return null;
  const project = await findVisibleProject(req, workspaceId, String(sprint.projectId));
  if (!project) return null;
  return { sprint, project };
}

function requireSprintsEnabled(res: Response, project: any): boolean {
  if (!project.settings?.enableSprints) {
    res.status(422).json({
      message: 'Sprints are turned off for this project. Enable them in project settings.',
      code: 'SPRINTS_DISABLED',
    });
    return false;
  }
  return true;
}

// ─── CRUD ───────────────────────────────────────────────────────────────────

export async function createSprint(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, goal, startDate, endDate, capacityPoints, capacityHours, teamId } = req.body ?? {};

    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }
    if (!startDate || !endDate) { res.status(400).json({ message: 'startDate and endDate are required' }); return; }

    const start = new Date(startDate);
    const end = new Date(endDate);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) { res.status(400).json({ message: 'Invalid dates' }); return; }
    if (start > end) { res.status(422).json({ message: 'startDate cannot be after endDate' }); return; }

    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!requireSprintsEnabled(res, project)) return;
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can create sprints' }); return;
    }

    // Sprints belong to the PROJECT, not to a team: one sprint holds work from every
    // team (a teamId in the request is ignored).
    void teamId;

    // Overlapping sprints make "which sprint is this task in" ambiguous.
    const overlap = await Sprint.findOne({
      projectId: project._id, isDeleted: false,
      startDate: { $lte: end }, endDate: { $gte: start },
    }).select('name startDate endDate').lean();
    if (overlap) {
      res.status(422).json({
        message: `Those dates overlap "${overlap.name}". Sprints in a project can't overlap.`,
        conflicting: { _id: overlap._id, name: overlap.name },
      });
      return;
    }

    const sprint = await Sprint.create({
      workspaceId, projectId: project._id,
      teamId: null,
      name: String(name).trim(), goal,
      startDate: start, endDate: end,
      capacityPoints: capacityPoints ?? null,
      capacityHours: capacityHours ?? null,
    });

    res.status(201).json({ sprint });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/create]');
  }
}

export async function listSprints(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const filter: Record<string, any> = { projectId: project._id, isDeleted: false };
    if (req.query.status) {
      const statuses = String(req.query.status).split(',').map((s) => s.trim());
      const bad = statuses.filter((s) => !SPRINT_STATUSES.includes(s as any));
      if (bad.length) { res.status(400).json({ message: `Invalid status: ${bad.join(', ')}` }); return; }
      filter.status = { $in: statuses };
    }
    if (req.query.teamId) {
      const t = String(req.query.teamId);
      if (t !== 'none' && !/^[a-f0-9]{24}$/i.test(t)) { res.status(400).json({ message: 'teamId must be a team id (or "none")' }); return; }
      filter.teamId = t === 'none' ? null : t;
    }
    if (req.query.from) filter.endDate   = { $gte: startOfISTDay(new Date(String(req.query.from))) };
    if (req.query.to)   filter.startDate = { $lte: endOfISTDay(new Date(String(req.query.to))) };

    const sprints = await Sprint.find(filter).sort({ startDate: -1 }).lean();

    // Live counts per sprint, so the dropdown can show "12 tasks, 8 done".
    const withCounts = await Promise.all(sprints.map(async (s) => {
      // Work items (subtasks are steps of one) and points counted once — the
      // same rule as the board header, burndown and capacity.
      const tasks = await Task.find({ sprintId: s._id, isDeleted: false }).select(SCOPE_FIELDS).lean();
      const all = scopeTotals(tasks);
      const done = scopeTotalsWhere(tasks, (t) => t.statusCategory === 'done');
      return { ...s, taskCount: all.count, doneCount: done.count, totalPoints: all.points };
    }));

    res.json({ sprints: withCounts, total: withCounts.length });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/list]');
  }
}

export async function updateSprint(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadSprint(req, String(req.params.sprintId));
    if (!loaded) { res.status(404).json({ message: 'Sprint not found' }); return; }
    const { sprint, project } = loaded;

    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can edit sprints' }); return;
    }

    const { name, goal, startDate, endDate, capacityPoints, capacityHours, retrospective } = req.body ?? {};
    if (name !== undefined)           sprint.name = String(name).trim();
    if (goal !== undefined)           sprint.goal = goal;
    if (startDate !== undefined)      sprint.startDate = new Date(startDate);
    if (endDate !== undefined)        sprint.endDate = new Date(endDate);
    if (capacityPoints !== undefined) sprint.capacityPoints = capacityPoints;
    if (capacityHours !== undefined)  sprint.capacityHours = capacityHours;
    // The retro happens whether or not the tool supports it — this is where it lands.
    if (retrospective !== undefined)  sprint.retrospective = retrospective;

    if (sprint.startDate > sprint.endDate) {
      res.status(422).json({ message: 'startDate cannot be after endDate' }); return;
    }

    await sprint.save();
    res.json({ sprint });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/update]');
  }
}

export async function deleteSprint(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadSprint(req, String(req.params.sprintId));
    if (!loaded) { res.status(404).json({ message: 'Sprint not found' }); return; }
    const { sprint, project } = loaded;

    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can delete sprints' }); return;
    }
    if (sprint.status === 'active') {
      res.status(422).json({ message: 'Complete the sprint before deleting it' }); return;
    }

    // Tasks return to the backlog rather than disappearing with the sprint.
    const moved = await Task.updateMany({ sprintId: sprint._id, isDeleted: false }, { sprintId: null });

    sprint.isDeleted = true;
    sprint.deletedAt = new Date();
    await sprint.save();

    res.json({ message: 'Sprint deleted', tasksReturnedToBacklog: moved.modifiedCount ?? 0 });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/delete]');
  }
}

// ─── START / COMPLETE ───────────────────────────────────────────────────────

export async function startSprint(req: Request, res: Response): Promise<void> {
  try {
    const loaded = await loadSprint(req, String(req.params.sprintId));
    if (!loaded) { res.status(404).json({ message: 'Sprint not found' }); return; }
    const { sprint, project } = loaded;

    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can start a sprint' }); return;
    }
    if (sprint.status !== 'planned') {
      res.status(422).json({ message: `This sprint is already ${sprint.status}` }); return;
    }

    // One running sprint per team (per project, on a team-less project).
    const alreadyActive = await Sprint.findOne({ projectId: project._id, teamId: sprint.teamId ?? null, status: 'active', isDeleted: false }).select('name').lean();
    if (alreadyActive) {
      res.status(409).json({ message: `"${alreadyActive.name}" is still active. Complete it first.` }); return;
    }

    const tasks = await Task.find({ sprintId: sprint._id, isDeleted: false }).select(SCOPE_FIELDS).lean();

    // The baseline the burndown measures against. Without a snapshot taken at
    // start, "remaining vs ideal" has nothing honest to compare to. Counted
    // once per piece of work: a parent's own estimate covers its subtasks'.
    const totals = scopeTotals(tasks);
    sprint.snapshot = {
      taskIds: tasks.map((t) => t._id) as any,
      totalPoints: totals.points,
      totalEstimateHours: totals.hours,
      totalTasks: totals.count,
      takenAt: new Date(),
    } as any;
    sprint.status = 'active';
    sprint.startedAt = new Date();
    try {
      await sprint.save();
    } catch (e: any) {
      // The old one-active-sprint-per-project index is still there (not yet
      // dropped at boot): drop it and try once more — never block a team.
      if (!isLegacySprintIndexError(e)) throw e;
      await dropLegacySprintIndex();
      await sprint.save();
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const proj = await Project.findById(project._id);
    if (proj) {
      pushActivity(proj, { text: `Sprint "${sprint.name}" started on ${fmtDateTime(new Date())}`, actor: actorName, type: 'sprint_started' });
      await proj.save();
    }

    await createActivityNotification({
      workspaceId: (req as any).workspaceId,
      actorId: String(actor.id),
      baseRecipientIds: (project.members || []).map((m: any) => String(m.memberId)),
      module: 'project',
      entityId: String(project._id),
      event: 'sprint_started',
      title: `Sprint started: ${sprint.name}`,
      message: `${actorName} started "${sprint.name}" with ${tasks.length} task(s)`,
      link: `/dashboard/projects?openId=${project._id}&view=sprints`,
    });

    res.json({ sprint });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/start]');
  }
}

export async function completeSprint(req: Request, res: Response): Promise<void> {
  try {
    const { carryOver, nextSprintId } = req.body ?? {};
    if (!['backlog', 'next'].includes(carryOver)) {
      res.status(400).json({
        message: 'carryOver must be "backlog" or "next" — incomplete work must go somewhere explicit, not silently vanish',
      });
      return;
    }

    const loaded = await loadSprint(req, String(req.params.sprintId));
    if (!loaded) { res.status(404).json({ message: 'Sprint not found' }); return; }
    const { sprint, project } = loaded;

    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can complete a sprint' }); return;
    }
    if (sprint.status !== 'active') {
      res.status(422).json({ message: 'Only an active sprint can be completed' }); return;
    }

    let target: any = null;
    if (carryOver === 'next') {
      if (!nextSprintId) { res.status(400).json({ message: 'nextSprintId is required when carryOver is "next"' }); return; }
      target = await Sprint.findOne({ _id: nextSprintId, projectId: project._id, teamId: sprint.teamId ?? null, isDeleted: false, status: 'planned' }).lean();
      if (!target) { res.status(404).json({ message: 'Target sprint not found, or it is not in "planned" state' }); return; }
    }

    // Everything below happens in ONE transaction: the sprint is closed and its
    // unfinished work is moved together, or nothing changes. The close is a
    // guarded updateOne (status must still be 'active') rather than sprint.save():
    // it is idempotent if the transaction is retried, and a second concurrent
    // "complete" gets modifiedCount 0 instead of moving the tasks twice.
    //
    // Unfinished WORK ITEMS carry over, and their subtasks go with them
    // (subtasks follow their parent). Moving every unfinished row on its own
    // split parents from their subtasks across sprints. An unfinished subtask
    // of a FINISHED parent stays: the parent counted as done here.
    const completedAt = new Date();
    let ids: any[] = [];
    let completedTasks = 0;
    let completedPointsTotal = 0;
    try {
      await inTransaction(async (session) => {
        const closed = await Sprint.updateOne(
          { _id: sprint._id, status: 'active', isDeleted: false },
          { status: 'completed', completedAt },
          { session },
        );
        if (closed.modifiedCount === 0) throw new SprintAlreadyClosedError();

        const incomplete = await Task.find({
          sprintId: sprint._id, isDeleted: false, statusCategory: { $ne: 'done' }, type: { $ne: 'subtask' },
        }).select('_id').session(session ?? null).lean();
        ids = incomplete.map((t) => t._id);
        if (ids.length) {
          const dest = target?._id ?? null;
          await Task.updateMany({ _id: { $in: ids } }, { sprintId: dest }, { session });
          await Task.updateMany({ parentTaskId: { $in: ids }, sprintId: sprint._id, isDeleted: false }, { sprintId: dest }, { session });
        }

        const remaining = await Task.find({ sprintId: sprint._id, isDeleted: false })
          .select(SCOPE_FIELDS).session(session ?? null).lean();
        const doneTotals = scopeTotalsWhere(remaining, (t) => t.statusCategory === 'done');
        completedTasks = doneTotals.count;
        completedPointsTotal = doneTotals.points;
      });
    } catch (err: any) {
      if (err instanceof SprintAlreadyClosedError) {
        res.status(422).json({ message: 'Only an active sprint can be completed' }); return;
      }
      throw err;
    }
    // Reflect the committed change on the in-memory document used in the response.
    sprint.status = 'completed';
    sprint.completedAt = completedAt;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const proj = await Project.findById(project._id);
    if (proj) {
      pushActivity(proj, {
        text: `Sprint "${sprint.name}" completed on ${fmtDateTime(new Date())} — ${completedTasks} done, ${ids.length} carried to ${carryOver === 'next' ? target.name : 'the backlog'}`,
        actor: actorName, type: 'sprint_completed',
      });
      await proj.save();
    }
    await refreshProjectProgress(project._id);

    res.json({
      sprint,
      completedTasks,
      completedPoints: completedPointsTotal,
      carriedOver: ids.length,
      carriedTo: carryOver === 'next' ? { _id: target._id, name: target.name } : 'backlog',
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/complete]');
  }
}

// ─── SCOPE ──────────────────────────────────────────────────────────────────

/**
 * Add / remove tasks. On an ACTIVE sprint every change is recorded in
 * `scopeChanges[]` — that's what lets the burndown draw a scope line instead
 * of quietly blaming the team for work that was added to them, and it answers
 * the first question asked in every retro.
 */
export async function changeSprintScope(req: Request, res: Response): Promise<void> {
  try {
    const { add = [], remove = [], addChildrenOf = [] } = req.body ?? {};
    if (!Array.isArray(add) || !Array.isArray(remove) || !Array.isArray(addChildrenOf)
      || (!add.length && !remove.length && !addChildrenOf.length)) {
      res.status(400).json({ message: 'add[], remove[] and/or addChildrenOf[] task ids are required' }); return;
    }

    const loaded = await loadSprint(req, String(req.params.sprintId));
    if (!loaded) { res.status(404).json({ message: 'Sprint not found' }); return; }
    const { sprint, project } = loaded;

    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }
    if (sprint.status === 'completed') {
      res.status(422).json({ message: 'A completed sprint cannot change scope' }); return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const track = sprint.status === 'active';

    // The same path every other way into or out of a sprint takes (create,
    // paste-a-list, bulk edit, clone, move-to-project): SprintScope refuses a
    // lone subtask and a task still sitting in a COMPLETED sprint (that's
    // history), moves everything under a task with it, and records the change
    // on every ACTIVE sprint involved — the one it leaves as well as this one.
    // This endpoint used to carry its own copy of those rules, without the
    // completed-sprint check or the record on the sprint being left.
    const scope = new SprintScope(project._id, actorName);
    scope.prime(sprint);
    const skipped: { taskId: string; reason: string }[] = [];

    const apply = async (task: any, to: any): Promise<boolean> => {
      if (task.type === 'subtask') {
        skipped.push({ taskId: String(task._id), reason: `${task.key} follows its parent's sprint — ${to ? 'add' : 'remove'} the parent instead` });
        return false;
      }
      try {
        if (!(await scope.move(task, to))) return false;
      } catch (e: any) {
        if (!(e instanceof SprintScopeError)) throw e;
        skipped.push({ taskId: String(task._id), reason: e.message });
        return false;
      }
      await task.save();
      return true;
    };

    const added: string[] = [];
    for (const id of add) {
      if (!mongoose.isValidObjectId(String(id))) continue;
      const task = await Task.findOne({ _id: id, projectId: project._id, isDeleted: false });
      if (!task || String(task.sprintId) === String(sprint._id)) continue;
      if (await apply(task, sprint._id)) added.push(task.key);
    }

    // "Add this epic's open stories": the epic itself never joins a sprint, but
    // its tasks / stories / bugs that are still open and sitting in the backlog
    // do. Ones already in another sprint are left alone rather than pulled out of it.
    const epicsWithNothing: string[] = [];
    for (const epicId of addChildrenOf) {
      if (!mongoose.isValidObjectId(String(epicId))) continue;
      const epic = await Task.findOne({ _id: epicId, projectId: project._id, type: 'epic', isDeleted: false }).select('key').lean();
      if (!epic) continue;
      const kids = await Task.find({
        parentTaskId: epic._id, projectId: project._id, isDeleted: false,
        type: { $in: MID_LEVEL_TYPES }, sprintId: null, statusCategory: { $ne: 'done' },
      });
      let moved = 0;
      for (const kid of kids) {
        if (await apply(kid, sprint._id)) { added.push(kid.key); moved += 1; }
      }
      if (!moved) epicsWithNothing.push((epic as any).key);
    }

    const removed: string[] = [];
    for (const id of remove) {
      if (!mongoose.isValidObjectId(String(id))) continue;
      const task = await Task.findOne({ _id: id, sprintId: sprint._id, isDeleted: false });
      if (!task) continue;
      if (await apply(task, null)) removed.push(task.key);
    }

    await scope.flush();

    res.json({
      sprint,
      added: added.length, removed: removed.length,
      addedKeys: added, removedKeys: removed,
      // Subtasks follow their parent, and completed sprints keep their work.
      skipped,
      epicsWithNothing,
      scopeTracked: track,
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/scope]');
  }
}

// ─── BURNDOWN / VELOCITY ────────────────────────────────────────────────────

/**
 * Daily remaining, the ideal line, AND the scope line.
 *
 * A burndown without the scope line quietly blames the team for work that was
 * added to them mid-sprint.
 */
export async function sprintBurndown(req: Request, res: Response): Promise<void> {
  try {
    const unit = String(req.query.unit || 'points');
    if (!['points', 'hours', 'count'].includes(unit)) {
      res.status(400).json({ message: 'unit must be points, hours or count' }); return;
    }

    const loaded = await loadSprint(req, String(req.params.sprintId));
    if (!loaded) { res.status(404).json({ message: 'Sprint not found' }); return; }
    const { sprint } = loaded;

    const tasks = await Task.find({ sprintId: sprint._id, isDeleted: false }).select(SCOPE_FIELDS).lean();

    // Every value is counted under ONE rule — the snapshot, the burn and each
    // scope change alike — so the lines can be compared. A parent's own
    // estimate covers its subtasks'; "count" counts work items, not steps.
    const counted: Map<string, number> = unit === 'count'
      ? new Map(tasks.map((t: any) => [String(t._id), isWorkItem(t) ? 1 : 0]))
      : countedValues(tasks, unit === 'points' ? 'storyPoints' : 'estimateHours');
    const valueOf = (t: any) => counted.get(String(t._id)) ?? 0;
    // Each recorded change carries its own value per unit. hours/count were
    // added later: older entries read as 0 hours / 1 item.
    const changeValue = (c: any) =>
      unit === 'points' ? (c.points ?? 0)
      : unit === 'hours' ? (c.hours ?? 0)
      : (c.count ?? 1);

    const baseline = sprint.snapshot
      ? (unit === 'points' ? sprint.snapshot.totalPoints
         : unit === 'hours' ? sprint.snapshot.totalEstimateHours
         : sprint.snapshot.totalTasks)
      : tasks.reduce((s, t) => s + valueOf(t), 0);

    // One point per calendar day of the sprint (IST), first day to last.
    // Labelling IST midnight with toISOString() put every date a day early,
    // and the series ran one day past the sprint's end.
    const firstKey = istDateKey(new Date(sprint.startDate));
    const lastKey = istDateKey(new Date(sprint.endDate));
    const dayKeys: string[] = [];
    for (let k = firstKey; k <= lastKey && dayKeys.length < 400; k = addDaysToDateKey(k, 1)) dayKeys.push(k);
    const totalDays = Math.max(1, dayKeys.length);
    const steps = Math.max(1, dayKeys.length - 1);
    const now = Date.now();

    const series: any[] = [];
    for (let i = 0; i < dayKeys.length; i++) {
      const day = dateOnlyFromKey(dayKeys[i]);
      if (startOfISTDay(day).getTime() > now) break; // the future has no data yet
      const dayEnd = endOfISTDay(day).getTime();

      const burned = tasks
        .filter((t: any) => t.completedAt && new Date(t.completedAt).getTime() <= dayEnd)
        .reduce((s, t) => s + valueOf(t), 0);

      // Scope as of this day: baseline plus every tracked change up to it.
      const scopeDelta = (sprint.scopeChanges || [])
        .filter((c: any) => new Date(c.at).getTime() <= dayEnd)
        .reduce((s: number, c: any) => s + (c.action === 'added' ? changeValue(c) : -changeValue(c)), 0);

      const r1 = (n: number) => Math.round(n * 10) / 10;
      series.push({
        date: dayKeys[i],
        remaining: r1(Math.max(0, baseline + scopeDelta - burned)),
        // Straight line from the baseline on day one to zero on the last day.
        ideal: r1(baseline * (1 - i / steps)),
        scope: r1(baseline + scopeDelta),
      });
    }

    res.json({
      unit, baseline, totalDays,
      hasSnapshot: !!sprint.snapshot,
      series,
      scopeChanges: sprint.scopeChanges,
      note: sprint.snapshot ? undefined : 'This sprint was never started, so there is no committed baseline — the chart uses current scope instead.',
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/burndown]');
  }
}

export async function sprintVelocity(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const limit = Math.min(20, Math.max(1, parseInt(String(req.query.limit ?? '6'), 10) || 6));
    const velocityFilter: Record<string, any> = { projectId: project._id, status: 'completed', isDeleted: false };
    if (req.query.teamId) {
      const t = String(req.query.teamId);
      if (t !== 'none' && !/^[a-f0-9]{24}$/i.test(t)) { res.status(400).json({ message: 'teamId must be a team id (or "none")' }); return; }
      velocityFilter.teamId = t === 'none' ? null : t;
    }
    const sprints = await Sprint.find(velocityFilter)
      .sort({ endDate: -1 }).limit(limit).lean();

    const rows = await Promise.all(sprints.reverse().map(async (s) => {
      const tasks = await Task.find({ sprintId: s._id, isDeleted: false }).select(SCOPE_FIELDS).lean();
      const done = scopeTotalsWhere(tasks, (t) => t.statusCategory === 'done');
      return {
        sprintId: s._id, name: s.name, endDate: s.endDate,
        committedPoints: s.snapshot?.totalPoints ?? 0,
        completedPoints: done.points,
        completedTasks: done.count,
        scopeAdded: (s.scopeChanges || []).filter((c: any) => c.action === 'added').reduce((x: number, c: any) => x + c.points, 0),
      };
    }));

    const avg = rows.length ? Math.round((rows.reduce((s, r) => s + r.completedPoints, 0) / rows.length) * 10) / 10 : 0;
    res.json({ sprints: rows, averageVelocity: avg });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/velocity]');
  }
}

// ─── SPRINT PLANNING ────────────────────────────────────────────────────────

/**
 * The two-pane planning screen in ONE call: a backlog page, the target
 * sprint's current contents, and the capacity block. Three separate calls
 * would make the client reconcile totals that must agree.
 */
export async function sprintPlanning(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const sprintId = req.query.sprintId ? String(req.query.sprintId) : null;
    // With teams, planning is per team: the team's next planned sprint and the
    // team's own backlog.
    const teamQ = req.query.teamId ? String(req.query.teamId) : null;
    if (teamQ && teamQ !== 'none' && !/^[a-f0-9]{24}$/i.test(teamQ)) {
      res.status(400).json({ message: 'teamId must be a team id (or "none")' }); return;
    }
    const teamFilter: Record<string, any> = teamQ ? { teamId: teamQ === 'none' ? null : teamQ } : {};
    let sprint: any = null;
    if (sprintId) {
      sprint = await Sprint.findOne({ _id: sprintId, projectId: project._id, isDeleted: false }).lean();
      if (!sprint) { res.status(404).json({ message: 'Sprint not found' }); return; }
    } else {
      sprint = await Sprint.findOne({ projectId: project._id, status: 'planned', isDeleted: false }).sort({ startDate: 1 }).lean();
    }

    // The backlog is the whole project's; a team is only a filter on it.
    const backlogTeam: Record<string, any> = teamFilter;

    const backlogLimit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
    const backlog = await Task.find({
      projectId: project._id, isDeleted: false, sprintId: null, ...backlogTeam,
      statusCategory: { $ne: 'done' }, type: { $ne: 'subtask' },
    }).sort({ order: 1 }).limit(backlogLimit).lean();

    const sprintTasks = sprint
      ? await Task.find({ sprintId: sprint._id, isDeleted: false }).sort({ order: 1 }).lean()
      : [];
    await hydrateTaskPeople(sprintTasks);

    // Capacity is what the team TYPED on the sprint, not something derived
    // from leave, shifts and attendance. Deliberately simple: the planning
    // screen compares "what we said we can do" against "what we've committed
    // to", and the committed side is one group-by over the sprint's tasks.
    const capacity = sprint ? buildCapacityBlock(sprint, sprintTasks) : null;

    res.json({
      sprint,
      sprintTasks,
      backlog,
      backlogTotal: await Task.countDocuments({
        projectId: project._id, isDeleted: false, sprintId: null, ...backlogTeam,
        statusCategory: { $ne: 'done' }, type: { $ne: 'subtask' },
      }),
      capacity,
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[sprints/planning]');
  }
}

/**
 * Committed vs typed capacity, with a per-assignee breakdown.
 *
 * Everything here is a sum over the sprint's own tasks — no cross-module
 * lookups, so the planning screen stays one fast query.
 */
function buildCapacityBlock(sprint: any, sprintTasks: any[]) {
  // Each task's estimate counts once: a parent's own estimate covers its
  // subtasks', otherwise each subtask counts — for whoever it's assigned to.
  const hrs = countedValues(sprintTasks, 'estimateHours');
  const pts = countedValues(sprintTasks, 'storyPoints');
  const byMember = new Map<string, { hours: number; points: number; tasks: number }>();
  for (const t of sprintTasks) {
    const key = t.assigneeId ? String(t.assigneeId) : 'unassigned';
    const cur = byMember.get(key) || { hours: 0, points: 0, tasks: 0 };
    cur.hours  += hrs.get(String(t._id)) ?? 0;
    cur.points += pts.get(String(t._id)) ?? 0;
    cur.tasks  += 1;
    byMember.set(key, cur);
  }

  const committedHours  = Math.round([...byMember.values()].reduce((s, m) => s + m.hours, 0) * 10) / 10;
  const committedPoints = [...byMember.values()].reduce((s, m) => s + m.points, 0);

  return {
    // Typed on the sprint. null means the team hasn't set one, in which case
    // there is nothing to compare against — say so rather than inventing a
    // number.
    capacityPoints: sprint.capacityPoints ?? null,
    capacityHours:  sprint.capacityHours ?? null,
    committedPoints,
    committedHours,
    pointsRemaining: sprint.capacityPoints != null ? sprint.capacityPoints - committedPoints : null,
    hoursRemaining:  sprint.capacityHours  != null ? Math.round((sprint.capacityHours - committedHours) * 10) / 10 : null,
    overCommittedPoints: sprint.capacityPoints != null && committedPoints > sprint.capacityPoints,
    overCommittedHours:  sprint.capacityHours  != null && committedHours  > sprint.capacityHours,
    byMember: [...byMember.entries()].map(([memberId, m]) => ({
      memberId: memberId === 'unassigned' ? null : memberId,
      committedHours: Math.round(m.hours * 10) / 10,
      committedPoints: m.points,
      taskCount: m.tasks,
    })),
  };
}