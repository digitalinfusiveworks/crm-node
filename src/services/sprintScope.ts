import Sprint from '../models/Sprint';
import Task from '../models/Task';

/**
 * Sprint scope — ONE place for two rules every sprint number depends on.
 *
 * 1. Counting. A sprint holds parents AND their subtasks, and both can carry
 *    estimates or points. Summing raw values double-counts every broken-down
 *    task. Rule: a task's own value counts unless an ancestor in the same set
 *    carries a value of its own (then the ancestor already accounts for it).
 *    Used by the snapshot, burndown, capacity, velocity and scope changes, so
 *    they all agree.
 *
 * 2. Moving. Any path that puts a task into a sprint or takes it out (create,
 *    bulk create, bulk edit, clone, move-to-project, the scope endpoint) goes
 *    through SprintScope: same-project check, completed sprints refused,
 *    subtasks follow their parent, and every change to an ACTIVE sprint is
 *    recorded in scopeChanges[] for the burndown's scope line.
 */

export type CountedField = 'storyPoints' | 'estimateHours';

export class SprintScopeError extends Error {
  status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.name = 'SprintScopeError';
    this.status = status;
  }
}

/** Per-task values that are safe to sum (see rule 1). */
export function countedValues(tasks: any[], field: CountedField): Map<string, number> {
  const own = new Map<string, number>();
  const parentOf = new Map<string, string | null>();
  for (const t of tasks) {
    const v = Number(t?.[field]);
    own.set(String(t._id), v > 0 ? v : 0);
    parentOf.set(String(t._id), t.parentTaskId ? String(t.parentTaskId) : null);
  }
  const coveredByAncestor = (id: string): boolean => {
    let p = parentOf.get(id) ?? null;
    for (let depth = 0; p && depth < 10; depth++) {
      if ((own.get(p) ?? 0) > 0) return true;
      p = parentOf.has(p) ? parentOf.get(p) ?? null : null;
    }
    return false;
  };
  const out = new Map<string, number>();
  for (const t of tasks) {
    const id = String(t._id);
    out.set(id, coveredByAncestor(id) ? 0 : own.get(id) ?? 0);
  }
  return out;
}

const sum = (m: Map<string, number>) => [...m.values()].reduce((s, v) => s + v, 0);
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Work items for the "count" unit: subtasks are steps of an item, not items. */
export const isWorkItem = (t: any) => t?.type !== 'subtask';

export interface ScopeTotals { points: number; hours: number; count: number }

/**
 * Totals under the counting rule for the tasks matching `pick` — computed over
 * the WHOLE set, so a subtask is still covered by its parent even when only
 * done tasks are being summed.
 */
export function scopeTotalsWhere(tasks: any[], pick: (t: any) => boolean): ScopeTotals {
  const pts = countedValues(tasks, 'storyPoints');
  const hrs = countedValues(tasks, 'estimateHours');
  let points = 0, hours = 0, count = 0;
  for (const t of tasks) {
    if (!pick(t)) continue;
    const id = String(t._id);
    points += pts.get(id) ?? 0;
    hours += hrs.get(id) ?? 0;
    if (isWorkItem(t)) count += 1;
  }
  return { points, hours: round1(hours), count };
}

/** Totals for a set of tasks under the counting rule. */
export function scopeTotals(tasks: any[]): ScopeTotals {
  return scopeTotalsWhere(tasks, () => true);
}

/** The fields the counting rule needs, for .select(). */
export const SCOPE_FIELDS = '_id parentTaskId type storyPoints estimateHours statusCategory completedAt assigneeId';

const VALUE_FIELDS = '_id parentTaskId type storyPoints estimateHours';

/**
 * Everything under a task — children and their children (epic → story →
 * subtask is three levels, so two below the task). They move with it: moving
 * only the direct children left an epic's subtasks in the old sprint, under
 * stories that had left it.
 */
async function descendantsOf(taskId: any): Promise<any[]> {
  const out: any[] = [];
  let parents = [taskId];
  for (let depth = 0; depth < 2 && parents.length; depth++) {
    const level = await Task.find({ parentTaskId: { $in: parents }, isDeleted: false }).select(VALUE_FIELDS).lean();
    out.push(...level);
    parents = level.map((t: any) => t._id);
  }
  return out;
}

export class SprintScope {
  private sprints = new Map<string, any>();
  private dirty = new Set<string>();

  constructor(private projectId: any, private actorName: string) {}

  /** Use a sprint document the caller already loaded, so there is one copy to change and save. */
  prime(sprint: any): void {
    if (sprint) this.sprints.set(String(sprint._id), sprint);
  }

  /** A sprint of THIS project (cached), or null. */
  async sprint(id: any): Promise<any> {
    if (!id) return null;
    const key = String(id);
    if (!this.sprints.has(key)) {
      const s = await Sprint.findOne({ _id: key, projectId: this.projectId, isDeleted: false });
      this.sprints.set(key, s);
    }
    return this.sprints.get(key);
  }

  /**
   * Same as target(). Sprints are project-wide now, so work from ANY team can go
   * in any sprint; the team argument is accepted only so older callers compile.
   */
  async targetFor(id: any, _teamId?: any): Promise<any> {
    return this.target(id);
  }

  /** A sprint work may be added to: this project's, and not completed. */
  async target(id: any): Promise<any> {
    if (!id) return null;
    const s = await this.sprint(id);
    if (!s) throw new SprintScopeError('Sprint not found in this project', 404);
    if (s.status === 'completed') throw new SprintScopeError(`"${s.name}" is completed — its scope can't change`);
    return s;
  }

  /** Record a change on an ACTIVE sprint (planned sprints have no baseline yet). */
  async record(sprint: any, task: any, action: 'added' | 'removed', totals?: { points: number; hours: number; count: number }) {
    if (!sprint || sprint.status !== 'active') return;
    const t = totals ?? scopeTotals([task, ...(await descendantsOf(task._id))]);
    sprint.scopeChanges.push({
      taskId: task._id, taskKey: task.key, action,
      points: t.points, hours: t.hours, count: t.count,
      at: new Date(), by: this.actorName,
    } as any);
    this.dirty.add(String(sprint._id));
  }

  /**
   * Put a (saved or about-to-be-saved) task into `toSprintId`, or the backlog
   * when null. Moves everything under it along with it and records the change on any
   * active sprint involved. The caller saves the task; call flush() at the end.
   * Returns false when nothing changed.
   */
  async move(task: any, toSprintId: any, opts: { isNew?: boolean } = {}): Promise<boolean> {
    const from = task.sprintId ? String(task.sprintId) : null;
    const to = toSprintId ? String(toSprintId) : null;
    if (from === to && !opts.isNew) return false;
    if (task.type === 'subtask') {
      throw new SprintScopeError(`${task.key || 'A subtask'} follows its parent's sprint — move the parent instead`);
    }
    // An epic spans several sprints, so it is never itself sprint work: its
    // stories are. (Taking a legacy epic OUT of a sprint, to === null, is fine.)
    if (task.type === 'epic' && to) {
      throw new SprintScopeError(`${task.key || 'An epic'} spans several sprints, so it can't be added to one — add its stories instead`);
    }
    const fromSprint = !opts.isNew && from ? await this.sprint(from) : null;
    if (fromSprint?.status === 'completed') {
      throw new SprintScopeError(`${task.key} belongs to "${fromSprint.name}", which is completed`);
    }
    const toSprint = await this.target(to);

    const below = opts.isNew ? [] : await descendantsOf(task._id);
    const totals = scopeTotals([task, ...below]);
    task.sprintId = toSprint?._id ?? null;
    if (below.length) {
      await Task.updateMany({ _id: { $in: below.map((t: any) => t._id) } }, { sprintId: task.sprintId });
    }
    if (fromSprint && from !== to) await this.record(fromSprint, task, 'removed', totals);
    if (toSprint && from !== to) await this.record(toSprint, task, 'added', totals);
    return true;
  }

  /** Save every sprint that gained a scope change. */
  async flush(): Promise<void> {
    for (const id of this.dirty) await this.sprints.get(id)?.save();
    this.dirty.clear();
  }
}