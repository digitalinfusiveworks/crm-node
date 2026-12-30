import { Request } from 'express';
import mongoose from 'mongoose';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import Project from '../models/Project';
import Task, { type TaskType, type TaskPriority } from '../models/Task';
import TimeLog from '../models/TimeLog';
import { addDaysToDateKey, dateOnlyFromKey, istDateKey, istDateTimeParts } from '../utils/istDate';

/**
 * "14 Jun 2026, 09:32" — the audit-trail format used across the CRM, always
 * in IST. Formatting in the server's own zone wrote UTC times into activity
 * history on any UTC host.
 */
export function fmtDateTime(d: Date): string {
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const p = istDateTimeParts(d);
  return `${p.day} ${months[Number(p.month) - 1]} ${p.year}, ${p.hour}:${p.minute}`;
}

export function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  return {
    id: (req as any).userId,
    model: (req as any).accountType === 'member' ? 'TeamMember' : 'User',
  };
}

export async function resolveActorName(id?: any, model?: string): Promise<string> {
  if (!id) return 'Someone';
  if (model === 'TeamMember') {
    const m = await TeamMember.findById(id).select('name').lean();
    return m?.name || 'Someone';
  }
  const u = await User.findById(id).select('name').lean();
  return u?.name || 'Someone';
}

/** Resolve a person reference to the dual-ref pair used everywhere in this codebase. */
export async function resolvePerson(
  workspaceId: string,
  id: any,
  model?: string,
): Promise<{ id: mongoose.Types.ObjectId; model: 'User' | 'TeamMember' } | null> {
  if (!id || !mongoose.isValidObjectId(id)) return null;
  if (model === 'User' || String(id) === String(workspaceId)) {
    const u = await User.findById(id).select('_id').lean();
    return u ? { id: u._id as any, model: 'User' } : null;
  }
  const m = await TeamMember.findOne({ _id: id, invitedBy: workspaceId, isDeleted: false }).select('_id').lean();
  if (m) return { id: m._id as any, model: 'TeamMember' };
  const u = await User.findById(id).select('_id').lean();
  return u ? { id: u._id as any, model: 'User' } : null;
}

/** Resolve a plain name to a person, mirroring resolvePersonByName in Leads. */
export async function resolvePersonByName(
  workspaceId: string,
  name: string,
): Promise<{ id: mongoose.Types.ObjectId; model: 'User' | 'TeamMember' } | null> {
  const rx = new RegExp(`^${String(name).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  const member = await TeamMember.findOne({ invitedBy: workspaceId, name: rx, isDeleted: false }).select('_id').lean();
  if (member) return { id: member._id as any, model: 'TeamMember' };
  const user = await User.findOne({ _id: workspaceId, name: rx }).select('_id').lean();
  return user ? { id: user._id as any, model: 'User' } : null;
}

const ACTIVITY_CAP = 200;

export function pushActivity(doc: any, entry: { text: string; actor?: string; type?: string }): void {
  doc.activity.unshift({ at: new Date(), ...entry } as any);
  if (doc.activity.length > ACTIVITY_CAP) doc.activity.length = ACTIVITY_CAP;
}

/** Max people on one task - a sanity cap, not a product rule. */
export const MAX_ASSIGNEES = 20;

/**
 * Everyone assigned to a task as { id, model } pairs, primary first. Reads the
 * new `assignees` list and falls back to the legacy single assignee, so tasks
 * created before multi-assign still behave as a list of one.
 */
export function taskAssigneePairs(task: any): { id: any; model: 'User' | 'TeamMember' }[] {
  const out: { id: any; model: 'User' | 'TeamMember' }[] = [];
  const seen = new Set<string>();
  const add = (id: any, model: any) => {
    if (!id || seen.has(String(id))) return;
    seen.add(String(id));
    out.push({ id, model: model === 'User' ? 'User' : 'TeamMember' });
  };
  if (task.assigneeId) add(task.assigneeId, task.assigneeModel);
  for (const a of task.assignees || []) add(a.memberId, a.memberModel);
  return out;
}

/**
 * Write the MAIN person and everyone else onto a task. assigneeId/assigneeModel
 * are the main person (null = nobody is the main person yet); `assignees` holds
 * the main person first, then the others. Nobody is listed twice.
 */
export function setTaskPeople(
  task: any,
  main: { id: any; model: 'User' | 'TeamMember' } | null,
  others: { id: any; model: 'User' | 'TeamMember' }[],
): void {
  const seen = new Set<string>(main ? [String(main.id)] : []);
  const rest = others.filter((p) => !seen.has(String(p.id)) && (seen.add(String(p.id)), true));
  task.assigneeId = main?.id ?? null;
  task.assigneeModel = main?.model ?? null;
  task.assignees = [...(main ? [main] : []), ...rest].map((p) => ({ memberId: p.id, memberModel: p.model }));
}

/** The people on a task other than its main person. */
export function taskOtherPeople(task: any): { id: any; model: 'User' | 'TeamMember' }[] {
  return taskAssigneePairs(task).filter((p) => String(p.id) !== String(task.assigneeId ?? ''));
}

/** Write a list of people onto a task, keeping the primary assignee in sync. */
export function setTaskAssignees(task: any, people: { id: any; model: 'User' | 'TeamMember' }[]): void {
  task.assignees = people.map((p) => ({ memberId: p.id, memberModel: p.model }));
  task.assigneeId = people[0]?.id ?? null;
  task.assigneeModel = people[0]?.model ?? null;
}

/** Hydrate assignee(s)/reporter names onto lean task rows in ONE pair of queries. */
export async function hydrateTaskPeople(tasks: any[]): Promise<void> {
  const userIds = new Set<string>();
  const memberIds = new Set<string>();
  for (const t of tasks) {
    for (const p of taskAssigneePairs(t)) (p.model === 'User' ? userIds : memberIds).add(String(p.id));
    if (t.reporterId) (t.reporterModel === 'User' ? userIds : memberIds).add(String(t.reporterId));
  }
  const [users, members] = await Promise.all([
    User.find({ _id: { $in: [...userIds] } }).select('name email').lean(),
    TeamMember.find({ _id: { $in: [...memberIds] } }).select('name email').lean(),
  ]);
  const byId = new Map<string, any>();
  for (const u of users)   byId.set(String(u._id), { _id: u._id, name: u.name, email: u.email, model: 'User' });
  for (const m of members) byId.set(String(m._id), { _id: m._id, name: m.name, email: m.email, model: 'TeamMember' });

  for (const t of tasks) {
    const list = taskAssigneePairs(t).map((p) => byId.get(String(p.id))).filter(Boolean);
    // `assignee` stays the primary so every existing screen keeps working;
    // `assignees` becomes the hydrated full list (people, not id pairs).
    t.assignee = t.assigneeId ? byId.get(String(t.assigneeId)) || null : null;
    t.assignees = list;
    t.reporter = t.reporterId ? byId.get(String(t.reporterId)) || null : null;
  }
}

/**
 * Allocate the next human-readable key with an atomic $inc.
 *   no team  → WEB-142        (project.taskSeq)
 *   a team   → WEB-TECH-7     (that team's own counter in project.teams[])
 * Each team counts from 1, so CWD-TECH-1 and CWD-SEO-1 can both exist.
 */
export async function allocateTaskKey(projectId: any, _teamId?: any): Promise<string> {
  // One numbering for the whole project: WEB-1, WEB-2, ... A task's team is just a
  // field on it - it no longer changes the key (the `_teamId` argument is ignored
  // and kept only so older callers still compile).
  const project = await Project.findByIdAndUpdate(
    projectId,
    { $inc: { taskSeq: 1 } },
    { returnDocument: 'after', select: 'key taskSeq' },
  ).lean();
  if (!project) throw new Error('Project not found while allocating a task key');
  return `${project.key}-${project.taskSeq}`;
}

/**
 * Recompute a parent's cached subtask counters. Called on any write that could
 * change them; also reconciled nightly by projectProgressRecalc.
 */
export async function refreshSubtaskCounters(parentTaskId: any): Promise<void> {
  if (!parentTaskId) return;
  const [total, done] = await Promise.all([
    Task.countDocuments({ parentTaskId, isDeleted: false }),
    Task.countDocuments({ parentTaskId, isDeleted: false, statusCategory: 'done' }),
  ]);
  // Derived counters don't touch updatedAt: it's the optimistic-lock version,
  // and bumping it here made the next edit of the parent a false STALE_WRITE.
  await Task.updateOne({ _id: parentTaskId }, { subtaskCount: total, subtasksDone: done }, { timestamps: false });
}

/**
 * The tasks that count toward a project's progress: stories, tasks and bugs.
 * Subtasks are excluded (counting them would double-weight whichever work
 * items happen to be broken down) and so are epics (they are containers -- an
 * epic's work is its child stories, which are counted themselves). The old
 * rule, "no parent", wrongly dropped every story that sits under an epic, so
 * an epic-organised project showed 0% however much was done.
 */
export const PROGRESS_ITEMS = { type: { $nin: ['subtask', 'epic'] as TaskType[] } };

/**
 * Recompute a project's cached progress from its work items (see
 * PROGRESS_ITEMS).
 */
export async function refreshProjectProgress(projectId: any): Promise<number> {
  const [total, done] = await Promise.all([
    Task.countDocuments({ projectId, isDeleted: false, ...PROGRESS_ITEMS }),
    Task.countDocuments({ projectId, isDeleted: false, ...PROGRESS_ITEMS, statusCategory: 'done' }),
  ]);
  const progress = total ? Math.round((done / total) * 100) : 0;
  // Derived — must not bump updatedAt, or every card move would make the next
  // project-settings save a false STALE_WRITE.
  await Project.updateOne({ _id: projectId }, { progress }, { timestamps: false });
  return progress;
}

/**
 * A task's cached loggedHours: its own entries plus its subtasks', walking up
 * to the parent. Derived, so it doesn't bump updatedAt (the optimistic-lock
 * version). Shared by the time-log endpoints and the idle-timer job.
 */
export async function recalcTaskLoggedHours(taskId: any): Promise<void> {
  if (!taskId) return;
  const subIds = (await Task.find({ parentTaskId: taskId, isDeleted: false }).select('_id').lean()).map((t) => t._id);
  const ids = [taskId, ...subIds];
  const agg = await TimeLog.aggregate([
    { $match: { taskId: { $in: ids.map((i) => new mongoose.Types.ObjectId(String(i))) }, isDeleted: false } },
    { $group: { _id: null, minutes: { $sum: '$durationMinutes' } } },
  ]);
  const hours = Math.round(((agg[0]?.minutes ?? 0) / 60) * 100) / 100;
  await Task.updateOne({ _id: taskId }, { loggedHours: hours }, { timestamps: false });

  const task = await Task.findById(taskId).select('parentTaskId').lean();
  if (task?.parentTaskId) await recalcTaskLoggedHours(task.parentTaskId);
}

/**
 * How full a board column is, for WIP limits — counted ONE way everywhere
 * (the board's header, the drag check, the grouped list): cards on the board
 * only (top-level, like the board itself), within one sprint when a sprint is
 * given. `sprintId: undefined` means "no sprint filter" (Kanban), `null` means
 * the backlog.
 */
export async function wipColumnCount(
  projectId: any,
  status: string,
  opts: { sprintId?: any; excludeTaskId?: any } = {},
): Promise<number> {
  const filter: Record<string, any> = { projectId, status, isDeleted: false, type: { $ne: 'subtask' } };
  if (opts.sprintId !== undefined) filter.sprintId = opts.sprintId;
  if (opts.excludeTaskId) filter._id = { $ne: opts.excludeTaskId };
  return Task.countDocuments(filter);
}

/** The sprint a WIP limit is judged within: the task's own when the project
 *  runs sprints (the Scrum board), none otherwise (Kanban). */
export function wipSprintScope(project: any, sprintId: any): any {
  return project?.settings?.enableSprints ? (sprintId ?? null) : undefined;
}

/**
 * "Fix login @ravi !high #bug tomorrow" → structured fields.
 *
 * Pure string parsing, no schema change, and it is the single biggest "this
 * feels like a real tool" moment for daily users. Unrecognised tokens stay in
 * the title rather than being silently eaten.
 */
export interface QuickAddResult {
  title: string;
  assigneeName?: string;
  priority?: TaskPriority;
  type?: TaskType;
  labels: string[];
  dueDate?: Date;
}

const PRIORITY_WORDS: Record<string, TaskPriority> = {
  lowest: 'lowest', low: 'low', med: 'medium', medium: 'medium',
  high: 'high', urgent: 'urgent', critical: 'urgent',
};
const TYPE_WORDS: Record<string, TaskType> = {
  bug: 'bug', task: 'task', story: 'story', epic: 'epic', subtask: 'subtask',
};

export function parseQuickAdd(raw: string, now: Date = new Date()): QuickAddResult {
  let text = String(raw || '').trim();
  const out: QuickAddResult = { title: text, labels: [] };

  // @assignee
  text = text.replace(/(^|\s)@([A-Za-z][\w.-]*)/g, (m, sp, name) => {
    if (!out.assigneeName) { out.assigneeName = name; return sp; }
    return m;
  });

  // !priority
  text = text.replace(/(^|\s)!([A-Za-z]+)/g, (m, sp, word) => {
    const p = PRIORITY_WORDS[String(word).toLowerCase()];
    if (p && !out.priority) { out.priority = p; return sp; }
    return m;
  });

  // #type or #label — a known type word sets the type, anything else is a label
  text = text.replace(/(^|\s)#([A-Za-z][\w-]*)/g, (m, sp, word) => {
    const lower = String(word).toLowerCase();
    if (TYPE_WORDS[lower] && !out.type) { out.type = TYPE_WORDS[lower]; return sp; }
    out.labels.push(word);
    return sp;
  });

  // Dates — only the unambiguous words, plus explicit YYYY-MM-DD. Anything
  // cleverer guesses wrong often enough to be worse than not trying.
  // Relative words resolve to the IST calendar day, stored like every other
  // date-only field (UTC midnight). Adding 24h to "now" kept the time of day,
  // which put "tomorrow" on today's date for anyone typing before 05:30 IST.
  const today = istDateKey(now);
  const dateWord = /(^|\s)(today|tomorrow|next week|\d{4}-\d{2}-\d{2})(?=\s|$)/i;
  const dm = text.match(dateWord);
  if (dm) {
    const token = dm[2].toLowerCase();
    if (token === 'today')          out.dueDate = dateOnlyFromKey(today);
    else if (token === 'tomorrow')  out.dueDate = dateOnlyFromKey(addDaysToDateKey(today, 1));
    else if (token === 'next week') out.dueDate = dateOnlyFromKey(addDaysToDateKey(today, 7));
    else {
      const parsed = new Date(token);
      if (!isNaN(parsed.getTime())) out.dueDate = parsed;
    }
    if (out.dueDate) text = text.replace(dateWord, '$1');
  }

  out.title = text.replace(/\s+/g, ' ').trim() || String(raw).trim();
  return out;
}