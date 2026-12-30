import { Request } from 'express';
import mongoose from 'mongoose';
import { TASK_TYPES, TASK_PRIORITIES } from '../models/Task';
import TaskLink, { LINK_TYPES, type LinkType } from '../models/TaskLink';
import Task from '../models/Task';
import Sprint from '../models/Sprint';
import { STATUS_CATEGORIES } from '../config/projectTemplates';
import { startOfISTDay, endOfISTDay, istDateKey, weekStartOfDateKey, addDaysToDateKey, dateOnlyFromKey } from '../utils/istDate';
import { castFilter } from '../utils/mongoCast';

/**
 * THE shared task filter parser.
 *
 * `GET /api/tasks` and `GET /api/tasks/export` both call this, so every filter
 * works identically on both and a filter added later works on both for free.
 * A second implementation inside the export controller drifts within a month
 * and produces a CSV that doesn't match what the user was looking at when they
 * clicked Export — which is the most common complaint about export features
 * anywhere.
 *
 * Filter grammar (documented in PROJECT_MANAGEMENT_API_SPEC.md §1):
 *   - different filters AND together
 *   - multi-value within one filter ORs
 *   - unknown keys are ignored silently, so a stale frontend build never 400s
 *   - invalid values for a KNOWN key are a 400 with the key named
 */

const DUE_STATES = ['overdue', 'today', 'tomorrow', 'this_week', 'next_week', 'no_date'] as const;

/**
 * Every FILTER key buildTaskFilter reads (paging, sort and grouping are not
 * filters). Saved views use this list to tell a known key from an unknown one,
 * so a filter added to the parser must be added here too or views drop it.
 */
export const TASK_FILTER_KEYS = [
  'status', 'statusCategory', 'type', 'priority',
  'assigneeId', 'reporterId', 'sprintId', 'teamId', 'parentTaskId', 'includeSubtasks', 'epicId',
  'labels', 'labelsMatch', 'isBlocked', 'hasEstimate', 'hasSubtasks', 'hasAttachments', 'milestoneId',
  'linkedTo', 'linkType', 'hasLinks', 'relatedModule', 'relatedEntityId',
  'dueState', 'dueFrom', 'dueTo', 'createdFrom', 'createdTo', 'updatedFrom', 'updatedTo', 'completedFrom', 'completedTo',
  'q',
] as const;

export class FilterError extends Error {
  constructor(message: string) { super(message); this.name = 'FilterError'; }
}

export function csv(value: any): string[] | null {
  if (value === undefined || value === null || value === '') return null;
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

export function bool(value: any): boolean | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'true'  || value === true)  return true;
  if (value === 'false' || value === false) return false;
  return null;
}

function oneOf(values: string[], allowed: readonly string[], key: string): string[] {
  const bad = values.filter((v) => !allowed.includes(v));
  if (bad.length) throw new FilterError(`Invalid ${key}: ${bad.join(', ')}. Allowed: ${allowed.join(', ')}`);
  return values;
}

/** ObjectId list, with `me` resolving to the caller and `unassigned`/`none` to null. */
function people(values: string[], req: Request): { ids: string[]; wantsNull: boolean } {
  const ids: string[] = [];
  let wantsNull = false;
  for (const v of values) {
    if (v === 'unassigned' || v === 'none') { wantsNull = true; continue; }
    ids.push(v === 'me' ? String((req as any).userId) : v);
  }
  return { ids, wantsNull };
}

/**
 * Pure validation of filter VALUES — no DB access, so it can run before the
 * project lookup. Without this, a typo'd `priority=urgentt` only surfaces
 * after a database round trip, and any DB hiccup turns a user error into a
 * 500. Cheap checks belong in front of expensive ones.
 */
export function validateTaskFilterValues(req: Request): void {
  const q = req.query as Record<string, any>;

  const enums: [string, readonly string[]][] = [
    ['statusCategory', STATUS_CATEGORIES],
    ['type',           TASK_TYPES],
    ['priority',       TASK_PRIORITIES],
  ];
  for (const [key, allowed] of enums) {
    const values = csv(q[key]);
    if (values) oneOf(values, allowed, key);
  }

  const linkTypes = csv(q.linkType);
  if (linkTypes) {
    const allowed = [...LINK_TYPES, 'blocked_by', 'duplicated_by', 'caused_by', 'cloned_by'];
    const bad = linkTypes.filter((t) => !allowed.includes(t as any));
    if (bad.length) throw new FilterError(`Invalid linkType: ${bad.join(', ')}. Allowed: ${allowed.join(', ')}`);
  }

  const teamIds = q.teamId && q.teamId !== 'none' ? csv(q.teamId) : null;
  if (teamIds && teamIds.some((t) => !/^[a-f0-9]{24}$/i.test(t))) {
    throw new FilterError('teamId must be a team id (or "none")');
  }

  if (q.dueState) {
    if (q.dueFrom || q.dueTo) {
      throw new FilterError('dueState cannot be combined with dueFrom/dueTo — pick one, two sources of truth for one field is a bug generator');
    }
    if (!DUE_STATES.includes(String(q.dueState) as any)) {
      throw new FilterError(`Invalid dueState: ${q.dueState}. Allowed: ${DUE_STATES.join(', ')}`);
    }
  }

  if (q.groupBy && !['status', 'assignee', 'priority', 'type', 'sprint'].includes(String(q.groupBy))) {
    throw new FilterError('groupBy must be one of: status, assignee, priority, type, sprint');
  }
}

export interface BuildTaskFilterOptions {
  /** My Tasks is the one legitimately cross-project list, bounded by assignee instead. */
  requireProjectId?: boolean;
  /** Project ids the caller may see — used by the cross-project paths. */
  allowedProjectIds?: mongoose.Types.ObjectId[];
}

export async function buildTaskFilter(
  req: Request,
  workspaceId: string,
  opts: BuildTaskFilterOptions = {},
): Promise<Record<string, any>> {
  const q = req.query as Record<string, any>;
  const filter: Record<string, any> = { workspaceId, isDeleted: false };
  const and: any[] = [];

  // ── Scope ────────────────────────────────────────────────────────────────
  if (opts.requireProjectId !== false) {
    if (!q.projectId) {
      throw new FilterError(
        'projectId is required. Use GET /api/tasks/my for your own tasks across projects, or GET /api/search?types=task to find a task by name.',
      );
    }
    filter.projectId = q.projectId;
  } else if (q.projectId) {
    filter.projectId = q.projectId;
  } else if (opts.allowedProjectIds) {
    filter.projectId = { $in: opts.allowedProjectIds };
  }

  // ── Attributes ───────────────────────────────────────────────────────────
  const status = csv(q.status);
  if (status) filter.status = { $in: status };

  const statusCategory = csv(q.statusCategory);
  if (statusCategory) filter.statusCategory = { $in: oneOf(statusCategory, STATUS_CATEGORIES, 'statusCategory') };

  const type = csv(q.type);
  if (type) filter.type = { $in: oneOf(type, TASK_TYPES, 'type') };

  const priority = csv(q.priority);
  if (priority) filter.priority = { $in: oneOf(priority, TASK_PRIORITIES, 'priority') };

  const assignee = csv(q.assigneeId);
  if (assignee) {
    const { ids, wantsNull } = people(assignee, req);
    const or: any[] = [];
    // Primary OR any of the extra assignees - a person on a shared task has it in their filter.
    if (ids.length)  or.push({ assigneeId: { $in: ids } }, { 'assignees.memberId': { $in: ids } });
    if (wantsNull)   or.push({ assigneeId: null });
    if (or.length === 1) Object.assign(filter, or[0]);
    else if (or.length) and.push({ $or: or });
  }

  const reporter = csv(q.reporterId);
  if (reporter) {
    const { ids } = people(reporter, req);
    if (ids.length) filter.reporterId = { $in: ids };
  }

  // sprintId accepts `none` (backlog) and `active` (the project's current sprint),
  // saving the client a lookup round trip.
  if (q.sprintId) {
    if (q.sprintId === 'none') {
      filter.sprintId = null;
    } else if (q.sprintId === 'active') {
      if (!filter.projectId) throw new FilterError('sprintId=active requires projectId');
      // `active` means "the project's running sprint". Sprints are project-wide;
      // teamId filters the TASKS (below), never which sprint is running.
      const activeQuery: Record<string, any> = { projectId: filter.projectId, status: 'active', isDeleted: false };
      const active = await Sprint.find(activeQuery).select('_id').lean();
      if (active.length === 1) {
        filter.sprintId = active[0]._id;
      } else if (active.length > 1) {
        filter.sprintId = { $in: active.map((s) => s._id) };
      } else {
        // No sprint is running, so "the current sprint" is empty. Falling back
        // to sprintId:null would have returned the whole BACKLOG instead.
        (filter.$and ||= []).push({ _id: { $in: [] } });
      }
    } else {
      filter.sprintId = q.sprintId;
    }
  }

  // teamId: one or more team ids, or `none` for team-less work.
  if (q.teamId) {
    if (q.teamId === 'none') filter.teamId = null;
    else {
      const teams = csv(q.teamId);
      if (teams?.length) filter.teamId = teams.length === 1 ? teams[0] : { $in: teams };
    }
  }

  // The board's default: top-level only, or a 12-subtask task floods the column.
  if (q.parentTaskId) {
    filter.parentTaskId = q.parentTaskId === 'none' ? null : q.parentTaskId;
  } else {
    const includeSubtasks = bool(q.includeSubtasks);
    // Hide subtasks only; stories/tasks/bugs under an epic are still work items.
    if (includeSubtasks === false && !filter.type) filter.type = { $ne: 'subtask' };
  }

  if (q.epicId) {
    if (q.epicId === 'none') filter.parentTaskId = null;
    else {
      // Everything under this epic: its direct children, plus their subtasks.
      const children = await Task.find({ workspaceId, parentTaskId: q.epicId, isDeleted: false }).select('_id').lean();
      const childIds = children.map((c) => c._id);
      and.push({ $or: [{ parentTaskId: q.epicId }, { parentTaskId: { $in: childIds } }] });
    }
  }

  const labels = csv(q.labels);
  if (labels) filter.labels = String(q.labelsMatch) === 'all' ? { $all: labels } : { $in: labels };

  const isBlocked = bool(q.isBlocked);
  if (isBlocked !== null) filter.isBlocked = isBlocked;

  const hasEstimate = bool(q.hasEstimate);
  if (hasEstimate === true)  filter.estimateHours = { $ne: null, $gt: 0 };
  if (hasEstimate === false) and.push({ $or: [{ estimateHours: null }, { estimateHours: 0 }] });

  const hasSubtasks = bool(q.hasSubtasks);
  if (hasSubtasks === true)  filter.subtaskCount = { $gt: 0 };
  if (hasSubtasks === false) filter.subtaskCount = 0;

  const hasAttachments = bool(q.hasAttachments);
  if (hasAttachments === true)  filter.attachmentCount = { $gt: 0 };
  if (hasAttachments === false) filter.attachmentCount = 0;

  if (q.milestoneId) filter.milestoneId = q.milestoneId === 'none' ? null : q.milestoneId;

  // ── Links ────────────────────────────────────────────────────────────────
  if (q.linkedTo || q.hasLinks !== undefined || q.linkType) {
    const linkedIds = await resolveLinkedTaskIds(workspaceId, q);
    if (linkedIds === null) {
      // hasLinks=false — exclude anything that appears on either side of a
      // link. Only this project's links matter, so look only at those rather
      // than loading every link in the workspace.
      const scope = filter.projectId
        ? await Task.distinct('_id', { projectId: filter.projectId, isDeleted: false })
        : null;
      const linked = await TaskLink.find({
        workspaceId, isDeleted: false,
        ...(scope ? { $or: [{ sourceTaskId: { $in: scope } }, { targetTaskId: { $in: scope } }] } : {}),
      }).select('sourceTaskId targetTaskId').lean();
      const inScope = scope ? new Set(scope.map(String)) : null;
      const ids = new Set<string>();
      for (const l of linked) {
        for (const id of [String(l.sourceTaskId), String(l.targetTaskId)]) {
          if (!inScope || inScope.has(id)) ids.add(id);
        }
      }
      filter._id = { $nin: [...ids] };
    } else {
      filter._id = { $in: linkedIds };
    }
  }

  // ── Related CRM records ──────────────────────────────────────────────────
  if (q.relatedModule || q.relatedEntityId) {
    const rel: Record<string, any> = {};
    if (q.relatedModule)   rel['relatedRecords.module']   = q.relatedModule;
    if (q.relatedEntityId) rel['relatedRecords.entityId'] = q.relatedEntityId;
    Object.assign(filter, rel);
  }

  // ── Dates ────────────────────────────────────────────────────────────────
  // Day boundaries resolve through the same IST helper Attendance and Leave
  // use, so the per-workspace timezone migration is additive here.
  if (q.dueState && (q.dueFrom || q.dueTo)) {
    throw new FilterError('dueState cannot be combined with dueFrom/dueTo — pick one, two sources of truth for one field is a bug generator');
  }

  if (q.dueState) {
    Object.assign(filter, dueStateFilter(String(q.dueState)));
  } else {
    const due: Record<string, Date> = {};
    if (q.dueFrom) due.$gte = startOfISTDay(new Date(String(q.dueFrom)));
    if (q.dueTo)   due.$lte = endOfISTDay(new Date(String(q.dueTo)));
    if (Object.keys(due).length) filter.dueDate = due;
  }

  applyRange(filter, 'createdAt',   q.createdFrom,   q.createdTo);
  applyRange(filter, 'updatedAt',   q.updatedFrom,   q.updatedTo);
  applyRange(filter, 'completedAt', q.completedFrom, q.completedTo);

  // ── Search ───────────────────────────────────────────────────────────────
  if (q.q) {
    const raw = String(q.q).trim();
    const rx = new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    and.push({ $or: [{ title: rx }, { key: rx }, { description: rx }, { previousKeys: rx }] });
  }

  if (and.length) filter.$and = and;
  return filter;
}

function applyRange(filter: Record<string, any>, field: string, from: any, to: any): void {
  const range: Record<string, Date> = {};
  if (from) range.$gte = startOfISTDay(new Date(String(from)));
  if (to)   range.$lte = endOfISTDay(new Date(String(to)));
  if (Object.keys(range).length) filter[field] = range;
}

function dueStateFilter(state: string): Record<string, any> {
  if (!DUE_STATES.includes(state as any)) {
    throw new FilterError(`Invalid dueState: ${state}. Allowed: ${DUE_STATES.join(', ')}`);
  }
  const now = new Date();
  const todayStart = startOfISTDay(now);
  const todayEnd   = endOfISTDay(now);
  const day = 24 * 60 * 60 * 1000;
  const week = calendarWeeks(now);

  switch (state) {
    case 'no_date':  return { dueDate: null };
    case 'overdue':  return { dueDate: { $ne: null, $lt: todayStart }, statusCategory: { $ne: 'done' } };
    case 'today':    return { dueDate: { $gte: todayStart, $lte: todayEnd } };
    case 'tomorrow': return { dueDate: { $gte: new Date(todayStart.getTime() + day), $lte: new Date(todayEnd.getTime() + day) } };
    // Calendar weeks, Monday to Sunday (IST) — what "due this week" means to
    // a person. It used to be "the next 7 days", so on a Friday "this week"
    // reached into next Thursday.
    case 'this_week':return { dueDate: { $gte: week.thisStart, $lte: week.thisEnd } };
    case 'next_week':return { dueDate: { $gte: week.nextStart, $lte: week.nextEnd } };
    default:         return {};
  }
}

/** IST calendar-week boundaries (Monday 00:00 → Sunday 23:59:59.999) for this week and next. */
export function calendarWeeks(now: Date = new Date()) {
  const monday = weekStartOfDateKey(istDateKey(now));
  const dayStart = (key: string) => startOfISTDay(dateOnlyFromKey(key));
  const dayEnd   = (key: string) => endOfISTDay(dateOnlyFromKey(key));
  return {
    thisStart: dayStart(monday),
    thisEnd:   dayEnd(addDaysToDateKey(monday, 6)),
    nextStart: dayStart(addDaysToDateKey(monday, 7)),
    nextEnd:   dayEnd(addDaysToDateKey(monday, 13)),
  };
}

/**
 * Task ids matching the link filters. Returns null to signal "tasks with NO
 * links" (hasLinks=false), which the caller inverts.
 */
async function resolveLinkedTaskIds(workspaceId: string, q: Record<string, any>): Promise<string[] | null> {
  const hasLinks = bool(q.hasLinks);
  if (hasLinks === false && !q.linkedTo && !q.linkType) return null;

  const linkFilter: Record<string, any> = { workspaceId, isDeleted: false };

  // linkType accepts the rendered inverse directions too ('blocked_by'), which
  // means matching on the OTHER side of the row.
  const requested = csv(q.linkType);
  let forwardTypes: LinkType[] | null = null;
  let reverseTypes: LinkType[] | null = null;
  if (requested) {
    forwardTypes = [];
    reverseTypes = [];
    for (const t of requested) {
      if (LINK_TYPES.includes(t as LinkType)) forwardTypes.push(t as LinkType);
      else if (t === 'blocked_by')     reverseTypes.push('blocks');
      else if (t === 'duplicated_by')  reverseTypes.push('duplicates');
      else if (t === 'caused_by')      reverseTypes.push('causes');
      else if (t === 'cloned_by')      reverseTypes.push('clones');
      else throw new FilterError(`Invalid linkType: ${t}`);
    }
  }

  const ids = new Set<string>();

  if (q.linkedTo) {
    const anchor = await resolveTaskRef(workspaceId, String(q.linkedTo));
    if (!anchor) throw new FilterError(`linkedTo "${q.linkedTo}" does not match a task in this workspace`);

    const asSource = await TaskLink.find({
      ...linkFilter, sourceTaskId: anchor,
      ...(forwardTypes?.length ? { type: { $in: forwardTypes } } : {}),
    }).select('targetTaskId').lean();
    const asTarget = await TaskLink.find({
      ...linkFilter, targetTaskId: anchor,
      ...(reverseTypes?.length ? { type: { $in: reverseTypes } } : {}),
    }).select('sourceTaskId').lean();

    for (const l of asSource) ids.add(String(l.targetTaskId));
    for (const l of asTarget) ids.add(String(l.sourceTaskId));
    return [...ids];
  }

  // No anchor: every task on the matching side of any link.
  if (forwardTypes?.length) {
    const rows = await TaskLink.find({ ...linkFilter, type: { $in: forwardTypes } }).select('sourceTaskId').lean();
    for (const l of rows) ids.add(String(l.sourceTaskId));
  }
  if (reverseTypes?.length) {
    const rows = await TaskLink.find({ ...linkFilter, type: { $in: reverseTypes } }).select('targetTaskId').lean();
    for (const l of rows) ids.add(String(l.targetTaskId));
  }
  if (!forwardTypes?.length && !reverseTypes?.length && hasLinks === true) {
    const rows = await TaskLink.find(linkFilter).select('sourceTaskId targetTaskId').lean();
    for (const l of rows) { ids.add(String(l.sourceTaskId)); ids.add(String(l.targetTaskId)); }
  }
  return [...ids];
}

/** Accepts an ObjectId or a task key (WEB-142, including a retired key). */
export async function resolveTaskRef(workspaceId: string, ref: string): Promise<mongoose.Types.ObjectId | null> {
  if (mongoose.isValidObjectId(ref)) {
    const byId = await Task.findOne({ _id: ref, workspaceId, isDeleted: false }).select('_id').lean();
    if (byId) return byId._id as any;
  }
  const key = String(ref).toUpperCase();
  const byKey = await Task.findOne({
    workspaceId, isDeleted: false,
    $or: [{ key }, { previousKeys: key }],
  }).select('_id').lean();
  return (byKey?._id as any) ?? null;
}

export const TASK_SORTABLE = [
  'order', 'dueDate', 'priority', 'createdAt', 'updatedAt',
  'title', 'key', 'storyPoints', 'estimateHours', 'loggedHours', 'completedAt',
];

/** Priority sorts by rank, not alphabetically — "high" before "low" matters. */
export const PRIORITY_RANK: Record<string, number> = {
  lowest: 0, low: 1, medium: 2, high: 3, urgent: 4,
};

/**
 * find() with a task sort — except that `priority` sorts by RANK (urgent >
 * high > medium > low > lowest). Mongo can't order a string field by a custom
 * sequence, so a priority sort runs as an aggregation over a computed rank;
 * every other sort stays a plain indexed find(). Same rows either way, plain
 * objects like .lean().
 */
export async function findTasksSorted(
  filter: Record<string, any>,
  sort: Record<string, 1 | -1>,
  skip = 0,
  limit = 0,
): Promise<any[]> {
  if (!('priority' in sort)) {
    let q = Task.find(filter).sort(sort);
    if (skip) q = q.skip(skip);
    if (limit) q = q.limit(limit);
    return q.lean();
  }
  const branches = Object.entries(PRIORITY_RANK).map(([p, rank]) => ({ case: { $eq: ['$priority', p] }, then: rank }));
  const $sort: Record<string, 1 | -1> = {};
  for (const [k, v] of Object.entries(sort)) $sort[k === 'priority' ? '_priorityRank' : k] = v;
  if (!('_id' in $sort)) $sort._id = 1; // stable order across pages
  const pipeline: any[] = [
    { $match: castFilter(Task, filter) },
    { $addFields: { _priorityRank: { $switch: { branches, default: -1 } } } },
    { $sort },
  ];
  if (skip) pipeline.push({ $skip: skip });
  if (limit) pipeline.push({ $limit: limit });
  pipeline.push({ $project: { _priorityRank: 0 } });
  return Task.aggregate(pipeline).allowDiskUse(true);
}

export function parseSort(sortParam: string, fallback: Record<string, 1 | -1>): Record<string, 1 | -1> {
  const sort: Record<string, 1 | -1> = {};
  for (const part of String(sortParam || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const desc = part.startsWith('-');
    const field = desc ? part.slice(1) : part;
    if (TASK_SORTABLE.includes(field)) sort[field] = desc ? -1 : 1;
  }
  return Object.keys(sort).length ? sort : fallback;
}