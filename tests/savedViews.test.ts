import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ViewError, parseScope, parseViewProjectId, normalizeViewName, nameKeyOf, sanitizeViewFilters,
  parseViewSort, parseViewGroupBy, parseViewColumns, parseBoolField, parseOrder, canEditView,
  serializeView, compareViews, VIEW_GROUP_BY,
} from '../src/services/savedViews';
import { TASK_FILTER_KEYS } from '../src/services/taskFilters';
import { SavedView, SavedViewDefault, VIEW_COLUMNS, VIEW_SCOPES } from '../src/models/SavedView';
import Project from '../src/models/Project';
import TeamMember from '../src/models/TeamMember';
import User from '../src/models/User';
import { listViews, createView, updateView, deleteView, setDefaultView } from '../src/controllers/views';

// Saved views (handover §9). The pure rules first, then every endpoint branch
// with the models stubbed — no database needed.

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const ME = '66f1bbbbbbbbbbbbbbbbbbbb';
const OTHER = '66f1cccccccccccccccccccc';
const PROJECT = '66f1dddddddddddddddddddd';
const VIEW = '66f1eeeeeeeeeeeeeeeeeeee';
const VIEW2 = '66f1ffffffffffffffffffff';
const SPRINT = '66f1999999999999999999aa';

const throwsView = (fn: () => any, status: number, match?: RegExp) =>
  assert.throws(fn, (e: any) => e instanceof ViewError && e.status === status && (!match || match.test(e.message)));

// ── Names, scope, project ────────────────────────────────────────────────────

test('view names are trimmed, single-spaced, required and at most 60 characters', () => {
  assert.equal(normalizeViewName('  QA   queue '), 'QA queue');
  throwsView(() => normalizeViewName('   '), 400, /name is required/);
  throwsView(() => normalizeViewName(undefined), 400);
  throwsView(() => normalizeViewName(42), 400);
  assert.equal(normalizeViewName('x'.repeat(60)).length, 60);
  throwsView(() => normalizeViewName('x'.repeat(61)), 400, /60/);
});

test('name clashes ignore case and spacing', () => {
  assert.equal(nameKeyOf(' My  Bugs '), nameKeyOf('my bugs'));
  assert.notEqual(nameKeyOf('Bugs'), nameKeyOf('Bugs 2'));
});

test('scope is required and must be one of the five screens', () => {
  throwsView(() => parseScope(undefined), 400, /scope is required/);
  throwsView(() => parseScope('kanban'), 400, /Invalid scope: kanban/);
  for (const s of VIEW_SCOPES) assert.equal(parseScope(s), s);
});

test('projectId is required for project screens and must be left out for My Tasks', () => {
  assert.equal(parseViewProjectId(PROJECT, 'board'), PROJECT);
  throwsView(() => parseViewProjectId(undefined, 'list'), 400, /projectId is required/);
  throwsView(() => parseViewProjectId('nope', 'list'), 400, /valid id/);
  assert.equal(parseViewProjectId(undefined, 'my_tasks'), null);
  assert.equal(parseViewProjectId('', 'my_tasks'), null);
  throwsView(() => parseViewProjectId(PROJECT, 'my_tasks'), 400, /cross-project/);
});

// ── Filters ──────────────────────────────────────────────────────────────────

test('filters: projectId, paging, sort and grouping are stripped without complaint', () => {
  const r = sanitizeViewFilters({ projectId: PROJECT, page: 3, limit: 50, cursor: 'x', sort: '-title', groupBy: 'status', limitPerGroup: 5, type: 'bug' }, 'list');
  assert.deepEqual(r.filters, { type: 'bug' });
  assert.deepEqual(r.ignored, []);
});

test('filters: unknown keys are dropped and reported, so an old build never breaks on save', () => {
  const r = sanitizeViewFilters({ type: 'bug', colour: 'red', swimlane: 'assignee' }, 'board');
  assert.deepEqual(r.filters, { type: 'bug' });
  assert.deepEqual(r.ignored.sort(), ['colour', 'swimlane']);
});

test('filters: the grammar is stored unresolved — "me" and "active" follow whoever opens the view', () => {
  const r = sanitizeViewFilters({ assigneeId: 'me', sprintId: 'active', statusCategory: 'todo,in_progress' }, 'list');
  assert.deepEqual(r.filters, { assigneeId: 'me', sprintId: 'active', statusCategory: 'todo,in_progress' });
});

test('filters: lists become CSV, numbers and booleans strings, empty values disappear', () => {
  const r = sanitizeViewFilters({
    priority: ['high', ' urgent '], hasEstimate: false, labels: ' web , q4 ', q: '  ', assigneeId: '', reporterId: null, status: [],
  }, 'list');
  assert.deepEqual(r.filters, { priority: 'high,urgent', hasEstimate: 'false', labels: 'web , q4' });
});

test('filters: objects are a 400 naming the key, and the filters themselves must be an object', () => {
  throwsView(() => sanitizeViewFilters({ priority: { $ne: 'low' } }, 'list'), 400, /priority/);
  throwsView(() => sanitizeViewFilters({ priority: [{ a: 1 }] }, 'list'), 400, /priority/);
  throwsView(() => sanitizeViewFilters('type=bug', 'list'), 400, /object/);
  throwsView(() => sanitizeViewFilters(['type'], 'list'), 400, /object/);
  assert.deepEqual(sanitizeViewFilters(undefined, 'list'), { filters: {}, ignored: [] });
});

test('filters: an invalid value for a known key is the same 400 GET /api/tasks gives', () => {
  throwsView(() => sanitizeViewFilters({ priority: 'urgentt' }, 'list'), 400, /Invalid priority: urgentt/);
  throwsView(() => sanitizeViewFilters({ type: 'bug,feature' }, 'list'), 400, /Invalid type: feature/);
  throwsView(() => sanitizeViewFilters({ statusCategory: 'blocked' }, 'list'), 400, /statusCategory/);
  throwsView(() => sanitizeViewFilters({ dueState: 'someday' }, 'list'), 400, /dueState/);
  throwsView(() => sanitizeViewFilters({ dueState: 'today', dueFrom: '2026-10-01' }, 'list'), 400, /cannot be combined/);
  throwsView(() => sanitizeViewFilters({ linkType: 'parent_of' }, 'list'), 400, /linkType/);
});

test('filters: yes/no filters take true or false', () => {
  assert.equal(sanitizeViewFilters({ isBlocked: 'true' }, 'list').filters.isBlocked, 'true');
  throwsView(() => sanitizeViewFilters({ isBlocked: 'yes' }, 'list'), 400, /isBlocked/);
  throwsView(() => sanitizeViewFilters({ includeSubtasks: 1 }, 'board'), 400, /includeSubtasks/);
});

test('filters: date filters must be real YYYY-MM-DD days', () => {
  assert.equal(sanitizeViewFilters({ dueFrom: '2026-10-05' }, 'list').filters.dueFrom, '2026-10-05');
  throwsView(() => sanitizeViewFilters({ dueTo: '2026-02-30' }, 'list'), 400, /dueTo/);
  throwsView(() => sanitizeViewFilters({ createdFrom: '5 Oct' }, 'list'), 400, /createdFrom/);
});

test('filters: ids are checked now, not weeks later when someone opens the view', () => {
  assert.equal(sanitizeViewFilters({ assigneeId: `me,unassigned,${OTHER}` }, 'list').filters.assigneeId, `me,unassigned,${OTHER}`);
  throwsView(() => sanitizeViewFilters({ assigneeId: 'ravi' }, 'list'), 400, /Invalid assigneeId: ravi/);
  throwsView(() => sanitizeViewFilters({ reporterId: 'unassigned' }, 'list'), 400, /reporterId/);
  assert.equal(sanitizeViewFilters({ sprintId: SPRINT }, 'list').filters.sprintId, SPRINT);
  throwsView(() => sanitizeViewFilters({ sprintId: `${SPRINT},none` }, 'list'), 400, /one value/);
  assert.equal(sanitizeViewFilters({ epicId: 'none', milestoneId: 'none', parentTaskId: 'none' }, 'backlog').filters.epicId, 'none');
  throwsView(() => sanitizeViewFilters({ epicId: 'WEB-1' }, 'backlog'), 400, /epicId/);
  throwsView(() => sanitizeViewFilters({ relatedEntityId: 'none' }, 'list'), 400, /relatedEntityId/);
});

test('filters: related records, labels matching and link targets are validated', () => {
  assert.equal(sanitizeViewFilters({ relatedModule: 'deal', relatedEntityId: OTHER }, 'list').filters.relatedModule, 'deal');
  throwsView(() => sanitizeViewFilters({ relatedModule: 'invoice' }, 'list'), 400, /relatedModule/);
  throwsView(() => sanitizeViewFilters({ labelsMatch: 'some' }, 'list'), 400, /labelsMatch/);
  assert.equal(sanitizeViewFilters({ linkedTo: 'WEB-142' }, 'list').filters.linkedTo, 'WEB-142');
  throwsView(() => sanitizeViewFilters({ linkedTo: 'WEB 142; drop' }, 'list'), 400, /linkedTo/);
});

test('filters: My Tasks views drop assigneeId, keep includeArchivedProjects, and cannot use the active sprint', () => {
  const r = sanitizeViewFilters({ assigneeId: OTHER, includeArchivedProjects: true, type: 'bug' }, 'my_tasks');
  assert.deepEqual(r.filters, { includeArchivedProjects: 'true', type: 'bug' });
  assert.deepEqual(r.ignored, ['assigneeId']);
  throwsView(() => sanitizeViewFilters({ sprintId: 'active' }, 'my_tasks'), 400, /cross-project/);
});

test('filters: screen-specific keys are kept only on their own screen', () => {
  assert.deepEqual(sanitizeViewFilters({ includeCompleted: 'false' }, 'gantt').filters, { includeCompleted: 'false' });
  assert.deepEqual(sanitizeViewFilters({ includeCompleted: 'false' }, 'list').ignored, ['includeCompleted']);
  assert.deepEqual(sanitizeViewFilters({ includeArchivedProjects: 'true' }, 'board').ignored, ['includeArchivedProjects']);
});

test('filters: values are capped in length', () => {
  assert.equal(sanitizeViewFilters({ q: 'x'.repeat(500) }, 'list').filters.q.length, 500);
  throwsView(() => sanitizeViewFilters({ q: 'x'.repeat(501) }, 'list'), 400, /q: at most 500/);
});

test('every filter key the task filter parser reads is a known saved-view key', () => {
  // Guards drift: a filter added to buildTaskFilter but not to TASK_FILTER_KEYS
  // would be dropped from every saved view without anyone noticing.
  const src = fs.readFileSync(path.join(__dirname, '../src/services/taskFilters.ts'), 'utf8');
  const body = src.slice(src.indexOf('export async function buildTaskFilter'), src.indexOf('function applyRange'));
  const read = new Set([...body.matchAll(/\bq\.([A-Za-z]+)/g)].map((m) => m[1]));
  read.delete('projectId'); // the view carries its own project
  const known = new Set<string>(TASK_FILTER_KEYS);
  const missing = [...read].filter((k) => !known.has(k));
  assert.deepEqual(missing, []);
});

// ── Sort, grouping, columns, flags ───────────────────────────────────────────

test('sort: up to three known fields, each optionally descending; anything else is a 400', () => {
  assert.equal(parseViewSort(undefined), null);
  assert.equal(parseViewSort(''), null);
  assert.equal(parseViewSort(' -priority , dueDate '), '-priority,dueDate');
  assert.equal(parseViewSort('-updatedAt,title,key'), '-updatedAt,title,key');
  throwsView(() => parseViewSort('title,key,dueDate,order'), 400, /at most 3/);
  throwsView(() => parseViewSort('-colour'), 400, /Unknown sort field: colour/);
  throwsView(() => parseViewSort('title,-title'), 400, /twice/);
  throwsView(() => parseViewSort(['title']), 400, /string/);
});

test('groupBy means what the screen groups by', () => {
  assert.deepEqual(VIEW_GROUP_BY.list, ['status', 'assignee', 'priority', 'type', 'sprint']);
  assert.equal(parseViewGroupBy('sprint', 'list'), 'sprint');
  assert.equal(parseViewGroupBy('epic', 'board'), 'epic');   // a swimlane
  assert.equal(parseViewGroupBy('epic', 'backlog'), 'epic');
  assert.equal(parseViewGroupBy('none', 'board'), null);
  assert.equal(parseViewGroupBy(undefined, 'my_tasks'), null);
  throwsView(() => parseViewGroupBy('epic', 'list'), 400, /Allowed: status/);
  throwsView(() => parseViewGroupBy('status', 'board'), 400, /board/);
  throwsView(() => parseViewGroupBy('priority', 'my_tasks'), 400, /doesn't apply/);
});

test('columns come from the allow-list, de-duplicated; null clears them', () => {
  assert.equal(VIEW_COLUMNS.length, 25);
  assert.equal(parseViewColumns(undefined), undefined);
  assert.deepEqual(parseViewColumns(null), []);
  assert.deepEqual(parseViewColumns(['key', 'title', 'key', 'dueDate']), ['key', 'title', 'dueDate']);
  throwsView(() => parseViewColumns(['key', 'colour']), 400, /Unknown column: colour/);
  throwsView(() => parseViewColumns('key,title'), 400, /array/);
});

test('flags take true/false and order takes a number', () => {
  assert.equal(parseBoolField(true, 'isShared'), true);
  assert.equal(parseBoolField('false', 'isShared'), false);
  throwsView(() => parseBoolField('yes', 'isDefault'), 400, /isDefault/);
  assert.equal(parseOrder(3), 3);
  assert.equal(parseOrder('2.5'), 2.5);
  throwsView(() => parseOrder('first'), 400, /order/);
  throwsView(() => parseOrder(Infinity), 400);
});

test('personal views are owner-only; shared views can also be edited by project managers', () => {
  assert.equal(canEditView({ isOwn: true, isShared: false, canManageProject: false }), true);
  assert.equal(canEditView({ isOwn: false, isShared: true, canManageProject: true }), true);
  assert.equal(canEditView({ isOwn: false, isShared: true, canManageProject: false }), false);
  assert.equal(canEditView({ isOwn: false, isShared: false, canManageProject: true }), false);
});

test('a serialised view says whose it is and whether it opens by default', () => {
  const v = { _id: VIEW, ownerId: ME, projectId: PROJECT, scope: 'board', name: 'QA', filters: { type: 'bug' }, isShared: true, order: 2 };
  const out = serializeView(v, { userId: ME, defaultViewId: VIEW, canEdit: true, ownerName: 'Asha' });
  assert.equal(out.isOwn, true);
  assert.equal(out.isDefault, true);
  assert.equal(out.projectId, PROJECT);
  assert.deepEqual(out.owner, { _id: ME, name: 'Asha' });
  assert.equal(serializeView(v, { userId: OTHER, defaultViewId: null, canEdit: false }).isOwn, false);
  assert.equal(serializeView({ ...v, projectId: null }, { userId: ME, canEdit: true }).projectId, null);
});

test('the dropdown sorts by order, then oldest first', () => {
  const rows = [
    { _id: 'c', order: 2, createdAt: '2026-10-01' },
    { _id: 'a', order: 1, createdAt: '2026-10-03' },
    { _id: 'b', order: 1, createdAt: '2026-10-02' },
  ];
  assert.deepEqual(rows.sort(compareViews).map((r) => r._id), ['b', 'a', 'c']);
});

// ── Index shape ──────────────────────────────────────────────────────────────

test('index: one name per person per screen, freed as soon as a view is deleted', () => {
  const idx = SavedView.schema.indexes().find(([, o]) => o?.name === 'one_name_per_person_per_screen');
  assert.ok(idx, 'unique name index missing');
  assert.deepEqual(Object.keys(idx![0]), ['workspaceId', 'ownerId', 'scope', 'projectId', 'nameKey']);
  assert.equal(idx![1].unique, true);
  assert.deepEqual(idx![1].partialFilterExpression, { isDeleted: false });
});

test('index: one default per person per screen, and the dropdown query is indexed', () => {
  const d = SavedViewDefault.schema.indexes().find(([, o]) => o?.name === 'one_default_per_person_per_screen');
  assert.ok(d);
  assert.deepEqual(Object.keys(d![0]), ['workspaceId', 'userId', 'scope', 'projectId']);
  assert.equal(d![1].unique, true);
  const list = SavedView.schema.indexes().find(([k]) => 'isShared' in k);
  assert.ok(list);
  assert.deepEqual(Object.keys(list![0]).slice(0, 3), ['workspaceId', 'projectId', 'scope']);
});

// ── Endpoints (models stubbed) ───────────────────────────────────────────────

/** A stand-in for a Mongoose query: chainable, and awaitable. */
function chain(result: any): any {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'populate']) p[m] = () => p;
  return p;
}
/** A stand-in for a hydrated document. */
function doc(fields: Record<string, any>) {
  const d: any = {
    ...fields,
    saved: 0,
    modified: [] as string[],
    markModified(p: string) { this.modified.push(p); },
    async save() { this.saved += 1; return this; },
    toObject() { const { saved, modified, markModified, save, toObject, ...rest } = this; return rest; },
  };
  return d;
}
function mockRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}
const ownerReq = (extra: Record<string, any> = {}): any => ({ workspaceId: WS, userId: ME, accountType: 'owner', query: {}, body: {}, params: {}, ...extra });
const memberReq = (extra: Record<string, any> = {}): any => ({ ...ownerReq(extra), accountType: 'member' });
const project = (members: any[] = []) => ({ _id: PROJECT, workspaceId: WS, ownerId: OTHER, members });
const viewRow = (over: Record<string, any> = {}) => ({
  _id: VIEW, workspaceId: WS, ownerId: ME, ownerModel: 'User', projectId: PROJECT, scope: 'board',
  name: 'QA queue', nameKey: 'qa queue', filters: { type: 'bug' }, sort: null, groupBy: null, columns: [],
  isShared: false, order: 1, isDeleted: false, createdAt: '2026-10-01', updatedAt: '2026-10-01', ...over,
});

/** Members: role lookups resolve to a plain (non-Admin) member; names resolve to "Someone". */
function stubPeople(t: any) {
  t.mock.method(TeamMember, 'findById', () => chain({ _id: ME, role: { accessLevel: 'Employee' } }));
  t.mock.method(TeamMember, 'find', () => chain([]));
  t.mock.method(User, 'find', () => chain([{ _id: ME, name: 'Asha' }]));
}

test('GET /views: a bad scope, or a projectId on My Tasks, is a 400 before any lookup', async (t) => {
  const find = t.mock.method(SavedView, 'find', () => chain([]));
  let res = mockRes();
  await listViews(ownerReq({ query: { scope: 'kanban', projectId: PROJECT } }), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await listViews(ownerReq({ query: { scope: 'my_tasks', projectId: PROJECT } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(find.mock.callCount(), 0);
});

test('GET /views: a project you cannot see is a 404', async (t) => {
  t.mock.method(Project, 'findOne', () => chain(null));
  const res = mockRes();
  await listViews(ownerReq({ query: { scope: 'board', projectId: PROJECT } }), res);
  assert.equal(res.statusCode, 404);
});

test('GET /views: your views and the project\'s shared ones, in order, with your default resolved', async (t) => {
  t.mock.method(Project, 'findOne', () => chain(project()));
  stubPeople(t);
  const find = t.mock.method(SavedView, 'find', () => chain([
    viewRow({ _id: VIEW2, ownerId: OTHER, ownerModel: 'TeamMember', isShared: true, name: 'Team QA', order: 0 }),
    viewRow(),
  ]));
  t.mock.method(SavedViewDefault, 'find', () => chain([{ scope: 'board', viewId: VIEW2 }]));
  const res = mockRes();
  await listViews(ownerReq({ query: { scope: 'board', projectId: PROJECT } }), res);
  assert.equal(res.statusCode, 200);
  const q: any = find.mock.calls[0].arguments[0];
  assert.deepEqual(q.$or, [{ ownerId: ME }, { isShared: true }]);
  assert.deepEqual(q.scope, { $in: ['board'] });
  assert.deepEqual(res.body.views.map((v: any) => v._id), [VIEW2, VIEW]);
  assert.equal(res.body.views[0].isOwn, false);
  assert.equal(res.body.views[0].isDefault, true);
  assert.equal(res.body.views[0].canEdit, true); // the workspace owner manages every project
  assert.equal(res.body.views[1].owner.name, 'Asha');
  assert.equal(res.body.defaultViewId, VIEW2);
});

test('GET /views: a project member sees shared views they can\'t edit; My Tasks lists only your own', async (t) => {
  stubPeople(t);
  t.mock.method(Project, 'findOne', () => chain(project([{ memberId: ME, projectRole: 'member' }])));
  const find = t.mock.method(SavedView, 'find', () => chain([viewRow({ ownerId: OTHER, isShared: true })]));
  t.mock.method(SavedViewDefault, 'find', () => chain([]));
  let res = mockRes();
  await listViews(memberReq({ query: { scope: 'board', projectId: PROJECT } }), res);
  assert.equal(res.body.views[0].canEdit, false);
  assert.equal(res.body.defaultViewId, null);

  res = mockRes();
  await listViews(memberReq({ query: {} }), res);
  const q: any = find.mock.calls[1].arguments[0];
  assert.deepEqual(q.$or, [{ ownerId: ME }]);
  assert.deepEqual(q.scope, { $in: ['my_tasks'] });
  assert.equal(q.projectId, null);
});

test('POST /views: saves the filter grammar as sent, at the end of your list', async (t) => {
  t.mock.method(Project, 'findOne', () => chain(project()));
  stubPeople(t);
  const findOne = t.mock.method(SavedView, 'findOne', (f: any) => chain('nameKey' in f ? null : { order: 4 }));
  t.mock.method(SavedView, 'countDocuments', () => chain(3));
  const create = t.mock.method(SavedView, 'create', async (fields: any) => doc({ _id: VIEW, ...fields }));
  const res = mockRes();
  await createView(ownerReq({
    body: { name: ' My  bugs ', scope: 'list', projectId: PROJECT, filters: { assigneeId: 'me', type: 'bug', page: 2, colour: 'red' }, sort: '-priority' },
  }), res);
  assert.equal(res.statusCode, 201);
  const fields: any = create.mock.calls[0].arguments[0];
  assert.equal(fields.name, 'My bugs');
  assert.equal(fields.nameKey, 'my bugs');
  assert.deepEqual(fields.filters, { assigneeId: 'me', type: 'bug' });
  assert.equal(fields.order, 5);
  assert.equal(fields.ownerModel, 'User');
  assert.deepEqual(res.body.ignoredFilters, ['colour']);
  assert.equal(res.body.view.isOwn, true);
  assert.equal(res.body.view.isDefault, false);
  assert.ok(findOne.mock.callCount() >= 2);
});

test('POST /views: a bad value is a 400 before any database work', async (t) => {
  const pf = t.mock.method(Project, 'findOne', () => chain(project()));
  for (const body of [
    { name: 'x', scope: 'list', projectId: PROJECT, sort: 'colour' },
    { name: 'x', scope: 'list', projectId: PROJECT, filters: { priority: 'urgentt' } },
    { name: 'x', scope: 'list', projectId: PROJECT, groupBy: 'epic' },
    { name: 'x', scope: 'list', projectId: PROJECT, columns: ['colour'] },
    { name: '', scope: 'list', projectId: PROJECT },
    { name: 'x', scope: 'list' },
  ]) {
    const res = mockRes();
    await createView(ownerReq({ body }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.ok(res.body.message);
  }
  assert.equal(pf.mock.callCount(), 0);
});

test('POST /views: a name you already use on this screen is a 409 carrying that view\'s id', async (t) => {
  t.mock.method(Project, 'findOne', () => chain(project()));
  t.mock.method(SavedView, 'findOne', () => chain({ _id: VIEW2, name: 'My bugs' }));
  const create = t.mock.method(SavedView, 'create', async () => doc({}));
  const res = mockRes();
  await createView(ownerReq({ body: { name: 'MY BUGS', scope: 'list', projectId: PROJECT } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'VIEW_NAME_TAKEN');
  assert.equal(res.body.viewId, VIEW2);
  assert.equal(create.mock.callCount(), 0);
});

test('POST /views: two tabs saving the same name at once still get a 409, not a 500', async (t) => {
  t.mock.method(Project, 'findOne', () => chain(project()));
  let lookups = 0;
  t.mock.method(SavedView, 'findOne', (f: any) => chain('nameKey' in f && lookups++ > 0 ? { _id: VIEW2, name: 'Bugs' } : null));
  t.mock.method(SavedView, 'countDocuments', () => chain(0));
  t.mock.method(SavedView, 'create', async () => { throw Object.assign(new Error('dup'), { code: 11000 }); });
  const res = mockRes();
  await createView(ownerReq({ body: { name: 'Bugs', scope: 'list', projectId: PROJECT } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.viewId, VIEW2);
});

test('POST /views: 50 views on one screen is the limit', async (t) => {
  t.mock.method(Project, 'findOne', () => chain(project()));
  t.mock.method(SavedView, 'findOne', () => chain(null));
  t.mock.method(SavedView, 'countDocuments', () => chain(50));
  const res = mockRes();
  await createView(ownerReq({ body: { name: 'One more', scope: 'board', projectId: PROJECT } }), res);
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, 'VIEW_LIMIT_REACHED');
});

test('POST /views: sharing needs project write access, and My Tasks views are never shared', async (t) => {
  stubPeople(t);
  t.mock.method(Project, 'findOne', () => chain(project([{ memberId: ME, projectRole: 'viewer' }])));
  let res = mockRes();
  await createView(memberReq({ body: { name: 'Team', scope: 'board', projectId: PROJECT, isShared: true } }), res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await createView(memberReq({ body: { name: 'Mine', scope: 'my_tasks', isShared: true } }), res);
  assert.equal(res.statusCode, 422);
});

test('POST /views: isDefault pins it for the caller on that screen', async (t) => {
  t.mock.method(Project, 'findOne', () => chain(project()));
  stubPeople(t);
  t.mock.method(SavedView, 'findOne', () => chain(null));
  t.mock.method(SavedView, 'countDocuments', () => chain(0));
  t.mock.method(SavedView, 'create', async (fields: any) => doc({ _id: VIEW, ...fields }));
  const upsert = t.mock.method(SavedViewDefault, 'findOneAndUpdate', () => chain(null));
  const res = mockRes();
  await createView(ownerReq({ body: { name: 'Start here', scope: 'backlog', projectId: PROJECT, groupBy: 'epic', isDefault: true } }), res);
  assert.equal(res.statusCode, 201);
  const [key, update, opts]: any[] = upsert.mock.calls[0].arguments;
  assert.deepEqual(key, { workspaceId: WS, userId: ME, scope: 'backlog', projectId: PROJECT });
  assert.equal(String(update.$set.viewId), VIEW);
  assert.equal(opts.upsert, true);
  assert.equal(res.body.view.isDefault, true);
  assert.equal(res.body.view.groupBy, 'epic');
});

test('PUT /views/:id: another person\'s personal view is not found', async (t) => {
  t.mock.method(SavedView, 'findOne', () => chain(doc(viewRow({ ownerId: OTHER }))));
  t.mock.method(Project, 'findOne', () => chain(project()));
  const res = mockRes();
  await updateView(ownerReq({ params: { viewId: VIEW }, body: { name: 'Mine now' } }), res);
  assert.equal(res.statusCode, 404);
});

test('PUT /views/:id: a shared view is editable by a project manager, not by a plain member', async (t) => {
  stubPeople(t);
  const v = doc(viewRow({ ownerId: OTHER, isShared: true }));
  t.mock.method(SavedView, 'findOne', (f: any) => chain('_id' in f && f._id === VIEW ? v : null));
  t.mock.method(SavedViewDefault, 'findOne', () => chain(null));
  let role = 'member';
  t.mock.method(Project, 'findOne', () => chain(project([{ memberId: ME, projectRole: role }])));

  let res = mockRes();
  await updateView(memberReq({ params: { viewId: VIEW }, body: { filters: { type: 'story' } } }), res);
  assert.equal(res.statusCode, 403);

  role = 'manager';
  res = mockRes();
  await updateView(memberReq({ params: { viewId: VIEW }, body: { filters: { type: 'story', extra: 1 }, sort: 'dueDate' } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(v.filters, { type: 'story' });
  assert.deepEqual(v.modified, ['filters']);
  assert.equal(v.saved, 1);
  assert.deepEqual(res.body.changed, ['filters', 'sort']);
  assert.deepEqual(res.body.ignoredFilters, ['extra']);
  assert.equal(res.body.view.isOwn, false);
});

test('PUT /views/:id: scope and project are fixed for life', async (t) => {
  t.mock.method(SavedView, 'findOne', () => chain(doc(viewRow())));
  t.mock.method(Project, 'findOne', () => chain(project()));
  let res = mockRes();
  await updateView(ownerReq({ params: { viewId: VIEW }, body: { scope: 'list' } }), res);
  assert.equal(res.statusCode, 422);
  res = mockRes();
  await updateView(ownerReq({ params: { viewId: VIEW }, body: { projectId: OTHER } }), res);
  assert.equal(res.statusCode, 422);
  res = mockRes();
  await updateView(ownerReq({ params: { viewId: VIEW }, body: { groupBy: 'status' } }), res); // not a board grouping
  assert.equal(res.statusCode, 400);
});

test('PUT /views/:id: renaming onto another of the owner\'s names is a 409; a change of case is not', async (t) => {
  stubPeople(t);
  const v = doc(viewRow());
  t.mock.method(SavedView, 'findOne', (f: any) => chain(f.nameKey === 'bugs' ? { _id: VIEW2, name: 'Bugs' } : 'nameKey' in f ? null : v));
  t.mock.method(Project, 'findOne', () => chain(project()));
  t.mock.method(SavedViewDefault, 'findOne', () => chain(null));
  let res = mockRes();
  await updateView(ownerReq({ params: { viewId: VIEW }, body: { name: 'bugs' } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.viewId, VIEW2);
  assert.equal(v.saved, 0);
  res = mockRes();
  await updateView(ownerReq({ params: { viewId: VIEW }, body: { name: 'QA Queue' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(v.name, 'QA Queue');
});

test('PUT /views/:id: un-sharing drops it from everyone else\'s defaults; sharing needs write access', async (t) => {
  stubPeople(t);
  const v = doc(viewRow({ isShared: true }));
  t.mock.method(SavedView, 'findOne', () => chain(v));
  t.mock.method(SavedViewDefault, 'findOne', () => chain(null));
  t.mock.method(Project, 'findOne', () => chain(project([{ memberId: ME, projectRole: 'viewer' }])));
  const del = t.mock.method(SavedViewDefault, 'deleteMany', () => chain({}));
  let res = mockRes();
  await updateView(memberReq({ params: { viewId: VIEW }, body: { isShared: false } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(v.isShared, false);
  assert.deepEqual(del.mock.calls[0].arguments[0], { viewId: VIEW, userId: { $ne: ME } });

  res = mockRes(); // a viewer can't put it back in the shared list
  await updateView(memberReq({ params: { viewId: VIEW }, body: { isShared: true } }), res);
  assert.equal(res.statusCode, 403);
});

test('DELETE /views/:id: soft delete, and nobody keeps it as a default', async (t) => {
  const v = doc(viewRow());
  t.mock.method(SavedView, 'findOne', () => chain(v));
  t.mock.method(Project, 'findOne', () => chain(project()));
  const del = t.mock.method(SavedViewDefault, 'deleteMany', () => chain({}));
  const res = mockRes();
  await deleteView(ownerReq({ params: { viewId: VIEW } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(v.isDeleted, true);
  assert.ok(v.deletedAt instanceof Date);
  assert.deepEqual(del.mock.calls[0].arguments[0], { viewId: VIEW });
});

test('DELETE /views/:id: a member can\'t delete someone else\'s shared view; a bad id is a 404', async (t) => {
  stubPeople(t);
  t.mock.method(SavedView, 'findOne', () => chain(doc(viewRow({ ownerId: OTHER, isShared: true }))));
  t.mock.method(Project, 'findOne', () => chain(project([{ memberId: ME, projectRole: 'member' }])));
  let res = mockRes();
  await deleteView(memberReq({ params: { viewId: VIEW } }), res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await deleteView(memberReq({ params: { viewId: 'not-an-id' } }), res);
  assert.equal(res.statusCode, 404);
});

test('PATCH /views/:id/default: anyone who can see a shared view can pin it, for themselves only', async (t) => {
  stubPeople(t);
  t.mock.method(SavedView, 'findOne', () => chain(doc(viewRow({ ownerId: OTHER, isShared: true }))));
  t.mock.method(Project, 'findOne', () => chain(project([{ memberId: ME, projectRole: 'viewer' }])));
  const upsert = t.mock.method(SavedViewDefault, 'findOneAndUpdate', () => chain({ viewId: VIEW2 }));
  const res = mockRes();
  await setDefaultView(memberReq({ params: { viewId: VIEW }, body: {} }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.isDefault, true);
  assert.equal(res.body.previousDefaultViewId, VIEW2);
  assert.equal((upsert.mock.calls[0].arguments[0] as any).userId, ME);
});

test('PATCH /views/:id/default: false clears only your own default, and only if it is this view', async (t) => {
  t.mock.method(SavedView, 'findOne', () => chain(doc(viewRow())));
  t.mock.method(Project, 'findOne', () => chain(project()));
  const del = t.mock.method(SavedViewDefault, 'deleteOne', () => chain({}));
  let res = mockRes();
  await setDefaultView(ownerReq({ params: { viewId: VIEW }, body: { isDefault: false } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(del.mock.calls[0].arguments[0], { workspaceId: WS, userId: ME, scope: 'board', projectId: PROJECT, viewId: VIEW });
  res = mockRes();
  await setDefaultView(ownerReq({ params: { viewId: VIEW }, body: { isDefault: 'maybe' } }), res);
  assert.equal(res.statusCode, 400);
});
