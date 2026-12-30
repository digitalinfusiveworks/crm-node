import mongoose from 'mongoose';
import { Request } from 'express';
import { RELATED_MODULES } from '../models/Task';
import { VIEW_SCOPES, VIEW_COLUMNS, VIEW_NAME_MAX, type ViewScope } from '../models/SavedView';
import { TASK_FILTER_KEYS, TASK_SORTABLE, FilterError, validateTaskFilterValues } from './taskFilters';

/**
 * Saved views — the pure half (handover §9). Everything here runs without a
 * database, so every validation branch is unit-tested and a bad request never
 * costs a round trip. controllers/views.ts does the lookups and the writes.
 */

export class ViewError extends Error {
  status: number;
  code?: string;
  extra?: Record<string, any>;
  constructor(message: string, status = 400, code?: string, extra?: Record<string, any>) {
    super(message);
    this.name = 'ViewError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const isProjectScope = (scope: ViewScope) => scope !== 'my_tasks';

export function parseScope(raw: any): ViewScope {
  if (raw === undefined || raw === null || raw === '') {
    throw new ViewError(`scope is required — one of: ${VIEW_SCOPES.join(', ')}`);
  }
  const scope = String(raw);
  if (!(VIEW_SCOPES as readonly string[]).includes(scope)) {
    throw new ViewError(`Invalid scope: ${scope}. Allowed: ${VIEW_SCOPES.join(', ')}`);
  }
  return scope as ViewScope;
}

/** A view's project rule: required for every scope except my_tasks, which must omit it. */
export function parseViewProjectId(raw: any, scope: ViewScope): string | null {
  const given = raw !== undefined && raw !== null && raw !== '';
  if (!isProjectScope(scope)) {
    if (given) throw new ViewError('My Tasks views are cross-project — leave projectId out');
    return null;
  }
  if (!given) throw new ViewError(`projectId is required for ${scope} views`);
  if (!mongoose.isValidObjectId(String(raw))) throw new ViewError('projectId must be a valid id');
  return String(raw);
}

// ── Name ─────────────────────────────────────────────────────────────────────

export function normalizeViewName(raw: any): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new ViewError('name is required');
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.length > VIEW_NAME_MAX) throw new ViewError(`name can be at most ${VIEW_NAME_MAX} characters`);
  return name;
}

/** "Bugs", "bugs" and " BUGS " are the same name to a person scanning a dropdown. */
export const nameKeyOf = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

// ── Filters ──────────────────────────────────────────────────────────────────

/** Never part of a stored filter: the view carries its own project, paging is the screen's job, and sort/grouping have their own fields. */
const STRIPPED_KEYS = ['projectId', 'page', 'limit', 'cursor', 'sort', 'groupBy', 'limitPerGroup'];

/** Keys a screen understands on top of the task filter grammar. */
const SCOPE_EXTRA_KEYS: Record<ViewScope, string[]> = {
  board: [], backlog: [], list: [],
  gantt: ['includeCompleted'],
  my_tasks: ['includeArchivedProjects'],
};
/** Task keys a screen overrides itself, so storing them would only mislead. */
const SCOPE_IGNORED_KEYS: Record<ViewScope, string[]> = {
  board: [], backlog: [], list: [], gantt: [],
  my_tasks: ['assigneeId'], // My Tasks is always the caller's
};

const BOOL_KEYS = ['includeSubtasks', 'isBlocked', 'hasEstimate', 'hasSubtasks', 'hasAttachments', 'hasLinks', 'includeCompleted', 'includeArchivedProjects'];
const DATE_KEYS = ['dueFrom', 'dueTo', 'createdFrom', 'createdTo', 'updatedFrom', 'updatedTo', 'completedFrom', 'completedTo'];
const MAX_VALUE_LENGTH = 500;

const isId = (v: string) => mongoose.isValidObjectId(v) && /^[a-f0-9]{24}$/i.test(v);
const csvOf = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);

function stringValue(key: string, value: any): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ViewError(`Invalid ${key}: must be a finite number`);
    return String(value);
  }
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value.map((v) => {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
      throw new ViewError(`Invalid ${key}: a list may only hold plain values`);
    }).filter(Boolean);
    return parts.length ? parts.join(',') : null;
  }
  throw new ViewError(`Invalid ${key}: send a value (or a list of values), not an object`);
}

function checkIds(key: string, value: string, sentinels: string[], single = false): void {
  const values = single ? [value] : csvOf(value);
  if (single && value.includes(',')) throw new ViewError(`Invalid ${key}: takes one value`);
  const bad = values.filter((v) => !sentinels.includes(v) && !isId(v));
  if (bad.length) {
    const also = sentinels.length ? `, or ${sentinels.join(' / ')}` : '';
    throw new ViewError(`Invalid ${key}: ${bad.join(', ')} — use an id${also}`);
  }
}

function isDateKey(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Clean a filter object for storage. Unknown keys are dropped silently — an
 * older build must never break on save — and returned as `ignored` so the
 * response can say what was left out. An invalid VALUE for a known key is a
 * 400 naming the key, exactly like GET /api/tasks.
 */
export function sanitizeViewFilters(raw: any, scope: ViewScope): { filters: Record<string, string>; ignored: string[] } {
  if (raw === undefined || raw === null) return { filters: {}, ignored: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ViewError('filters must be an object of query parameters, e.g. { "type": "bug", "assigneeId": "me" }');
  }

  const known = new Set<string>([...TASK_FILTER_KEYS, ...SCOPE_EXTRA_KEYS[scope]]);
  SCOPE_IGNORED_KEYS[scope].forEach((k) => known.delete(k));

  const filters: Record<string, string> = {};
  const ignored: string[] = [];
  for (const key of Object.keys(raw)) {
    if (STRIPPED_KEYS.includes(key)) continue;
    if (!known.has(key)) { ignored.push(key); continue; }
    const value = stringValue(key, raw[key]);
    if (value === null) continue; // omitted means "no constraint" — nothing to store
    if (value.length > MAX_VALUE_LENGTH) throw new ViewError(`Invalid ${key}: at most ${MAX_VALUE_LENGTH} characters`);
    filters[key] = value;
  }

  // The same value checks GET /api/tasks runs (enums, dueState, linkType).
  try {
    validateTaskFilterValues({ query: filters } as unknown as Request);
  } catch (e: any) {
    if (e instanceof FilterError) throw new ViewError(e.message);
    throw e;
  }

  // And the ones the list only discovers at query time, as a 400 or a cast
  // error. A saved view is opened again weeks later, so catch them now.
  for (const key of BOOL_KEYS) {
    if (key in filters && !['true', 'false'].includes(filters[key])) throw new ViewError(`Invalid ${key}: use true or false`);
  }
  for (const key of DATE_KEYS) {
    if (key in filters && !isDateKey(filters[key])) throw new ViewError(`Invalid ${key}: use a date as YYYY-MM-DD`);
  }
  if ('assigneeId' in filters)  checkIds('assigneeId', filters.assigneeId, ['me', 'unassigned', 'none']);
  if ('reporterId' in filters)  checkIds('reporterId', filters.reporterId, ['me']);
  if ('sprintId' in filters) {
    checkIds('sprintId', filters.sprintId, ['none', 'active'], true);
    if (scope === 'my_tasks' && filters.sprintId === 'active') {
      throw new ViewError('Invalid sprintId: "active" needs a project, and My Tasks views are cross-project');
    }
  }
  if ('parentTaskId' in filters)    checkIds('parentTaskId', filters.parentTaskId, ['none'], true);
  if ('epicId' in filters)          checkIds('epicId', filters.epicId, ['none'], true);
  if ('milestoneId' in filters)     checkIds('milestoneId', filters.milestoneId, ['none'], true);
  if ('relatedEntityId' in filters) checkIds('relatedEntityId', filters.relatedEntityId, [], true);
  if ('relatedModule' in filters && !(RELATED_MODULES as readonly string[]).includes(filters.relatedModule)) {
    throw new ViewError(`Invalid relatedModule: ${filters.relatedModule}. Allowed: ${RELATED_MODULES.join(', ')}`);
  }
  if ('labelsMatch' in filters && !['any', 'all'].includes(filters.labelsMatch)) {
    throw new ViewError('Invalid labelsMatch: use any or all');
  }
  if ('linkedTo' in filters && !/^[A-Za-z0-9_-]{1,40}$/.test(filters.linkedTo)) {
    throw new ViewError('Invalid linkedTo: use a task id or a key like WEB-142');
  }

  return { filters, ignored };
}

// ── Sort, grouping, columns ──────────────────────────────────────────────────

export const VIEW_SORT_MAX_FIELDS = 3;

/** "-priority,dueDate" → the same string, checked. An unknown field is a 400 (unlike filter keys). */
export function parseViewSort(raw: any): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new ViewError('sort must be a string like "-priority,dueDate"');
  const parts = csvOf(raw);
  if (!parts.length) return null;
  if (parts.length > VIEW_SORT_MAX_FIELDS) throw new ViewError(`sort takes at most ${VIEW_SORT_MAX_FIELDS} fields`);
  const seen = new Set<string>();
  for (const part of parts) {
    const field = part.startsWith('-') ? part.slice(1) : part;
    if (!TASK_SORTABLE.includes(field)) {
      throw new ViewError(`Unknown sort field: ${field}. Allowed: ${TASK_SORTABLE.join(', ')}`);
    }
    if (seen.has(field)) throw new ViewError(`sort lists ${field} twice`);
    seen.add(field);
  }
  return parts.join(',');
}

/**
 * What "group by" means depends on the screen. The list groups like
 * GET /api/tasks?groupBy=; the board's grouping is its swimlanes; the backlog
 * groups by epic. Gantt and My Tasks have one fixed layout.
 */
export const VIEW_GROUP_BY: Record<ViewScope, readonly string[]> = {
  list:     ['status', 'assignee', 'priority', 'type', 'sprint'],
  board:    ['assignee', 'priority', 'epic', 'story'],
  backlog:  ['epic'],
  gantt:    [],
  my_tasks: [],
};

export function parseViewGroupBy(raw: any, scope: ViewScope): string | null {
  if (raw === undefined || raw === null || raw === '' || raw === 'none') return null;
  const value = String(raw);
  const allowed = VIEW_GROUP_BY[scope];
  if (!allowed.length) throw new ViewError(`groupBy doesn't apply to ${scope} views`);
  if (!allowed.includes(value)) throw new ViewError(`Invalid groupBy for ${scope} views: ${value}. Allowed: ${allowed.join(', ')}`);
  return value;
}

/** undefined = not sent (leave as is); null = clear. */
export function parseViewColumns(raw: any): string[] | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  if (!Array.isArray(raw)) throw new ViewError('columns must be an array of column names');
  const bad = raw.filter((c) => typeof c !== 'string' || !(VIEW_COLUMNS as readonly string[]).includes(c));
  if (bad.length) throw new ViewError(`Unknown column: ${bad.map(String).join(', ')}. Allowed: ${VIEW_COLUMNS.join(', ')}`);
  return [...new Set(raw as string[])];
}

export function parseBoolField(raw: any, key: string): boolean {
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  throw new ViewError(`${key} must be true or false`);
}

export function parseOrder(raw: any): number {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 1e6) {
    throw new ViewError('order must be a number');
  }
  return n;
}

// ── Permissions & output ─────────────────────────────────────────────────────

/**
 * Personal views are owner-only. A SHARED view can also be edited by whoever
 * manages the project (owner, Admin, project owner, project manager) — they
 * curate the project's shared list.
 */
export function canEditView(o: { isOwn: boolean; isShared: boolean; canManageProject: boolean }): boolean {
  return o.isOwn || (o.isShared && o.canManageProject);
}

export function serializeView(view: any, ctx: { userId: string; defaultViewId?: string | null; canEdit: boolean; ownerName?: string | null }) {
  const id = String(view._id);
  return {
    _id: id,
    name: view.name,
    scope: view.scope,
    projectId: view.projectId ? String(view.projectId) : null,
    filters: view.filters || {},
    sort: view.sort ?? null,
    groupBy: view.groupBy ?? null,
    columns: view.columns || [],
    isShared: !!view.isShared,
    order: view.order ?? 0,
    isOwn: String(view.ownerId) === ctx.userId,
    isDefault: !!ctx.defaultViewId && ctx.defaultViewId === id,
    canEdit: ctx.canEdit,
    owner: { _id: String(view.ownerId), name: ctx.ownerName ?? null },
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

/** Dropdown order: the user-set order, then oldest first so new views land at the end. */
export function compareViews(a: any, b: any): number {
  return (a.order ?? 0) - (b.order ?? 0)
    || new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
    || String(a._id).localeCompare(String(b._id));
}
