import test from 'node:test';
import assert from 'node:assert/strict';
import Task from '../src/models/Task';
import TaskLink from '../src/models/TaskLink';
import Project from '../src/models/Project';
import TeamMember from '../src/models/TeamMember';
import User from '../src/models/User';
import { getTask, moveTaskStatus } from '../src/controllers/tasks';

// The Jira-style task page (/dashboard/tasks/WEB-142) and the status dropdown
// on backlog rows. Models are stubbed — no database needed.

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const ME = '66f1bbbbbbbbbbbbbbbbbbbb';
const PROJECT = '66f1dddddddddddddddddddd';
const TASK = '66f1eeeeeeeeeeeeeeeeeeee';
const EPIC = '66f1ffffffffffffffffffff';

/** A stand-in for a Mongoose query: chainable, and awaitable. */
function chain(result: any): any {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'populate']) p[m] = () => p;
  return p;
}
function mockRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}
const req = (extra: Record<string, any> = {}): any => ({ workspaceId: WS, userId: ME, accountType: 'owner', params: {}, body: {}, query: {}, ...extra });
const project = {
  _id: PROJECT, workspaceId: WS, ownerId: ME, members: [], settings: {},
  taskStatuses: [
    { key: 'todo', label: 'To Do', category: 'todo', order: 0 },
    { key: 'doing', label: 'Doing', category: 'in_progress', order: 1 },
    { key: 'done', label: 'Done', category: 'done', order: 2 },
  ],
};
function taskDoc(over: Record<string, any> = {}) {
  const fields = {
    _id: TASK, workspaceId: WS, projectId: PROJECT, key: 'WEB-142', title: 'Pricing page', type: 'story',
    status: 'todo', statusCategory: 'todo', order: 'k', parentTaskId: EPIC, activity: [] as any[], ...over,
  };
  return { ...fields, saved: 0, async save() { this.saved += 1; return this; }, toObject() { const { saved, save, toObject, ...rest } = this as any; return rest; } };
}
/** Everything getTask reads besides the task itself. */
function stubReads(t: any) {
  t.mock.method(Project, 'findOne', () => chain(project));
  t.mock.method(Project, 'find', () => chain([]));
  t.mock.method(Task, 'find', () => chain([]));
  t.mock.method(TaskLink, 'find', () => chain([]));
  t.mock.method(User, 'find', () => chain([]));
  t.mock.method(TeamMember, 'find', () => chain([]));
}

test('a task opens by its key, and its parent comes along for the breadcrumb', async (t) => {
  stubReads(t);
  const doc = taskDoc();
  const lookups: any[] = [];
  t.mock.method(Task, 'findOne', (f: any) => {
    lookups.push(f);
    if (f.$or) return chain({ _id: TASK });                          // the key → its id
    if (String(f._id) === TASK) return chain(doc);
    if (String(f._id) === EPIC) return chain({ _id: EPIC, key: 'WEB-7', title: 'Project management', type: 'epic' });
    return chain(null);
  });
  const res = mockRes();
  await getTask(req({ params: { id: 'web-142' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(String(res.body.task._id), TASK);
  assert.deepEqual(lookups[0].$or, [{ key: 'WEB-142' }, { previousKeys: 'WEB-142' }]); // case-insensitive, retired keys too
  assert.equal(res.body.task.parent.key, 'WEB-7');
});

test('a key is looked up as a key, never queried as an _id (12-character keys included)', async (t) => {
  stubReads(t);
  const seen: any[] = [];
  t.mock.method(Task, 'findOne', (f: any) => { seen.push(f); return chain(null); });
  const res = mockRes();
  await getTask(req({ params: { id: 'WEBSITES-123' } }), res);
  assert.equal(res.statusCode, 404);
  assert.ok(seen.some((f) => f.$or), 'looked it up by key');
  assert.ok(!seen.some((f) => f._id === 'WEBSITES-123'), 'never queried it as an _id');
});

test('an unknown key is a plain 404, not a cast error', async (t) => {
  stubReads(t);
  t.mock.method(Task, 'findOne', () => chain(null));
  const res = mockRes();
  await getTask(req({ params: { id: 'NOPE-1' } }), res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.message, 'Task not found');
});

test('a top-level task has no parent in the response', async (t) => {
  stubReads(t);
  t.mock.method(Task, 'findOne', (f: any) => chain(String(f._id) === TASK ? taskDoc({ parentTaskId: null }) : null));
  const res = mockRes();
  await getTask(req({ params: { id: TASK } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.task.parent, null);
});

/** moveTaskStatus's writes and side reads. */
function stubStatusMove(t: any, doc: any, neighbours: Record<string, string> = {}) {
  t.mock.method(Project, 'findOne', () => chain(project));
  t.mock.method(Project, 'updateOne', () => chain({}));
  t.mock.method(Task, 'countDocuments', () => chain(0));
  t.mock.method(Task, 'updateOne', () => chain({}));
  t.mock.method(User, 'findById', () => chain({ name: 'Asha' }));
  t.mock.method(Task, 'findOne', (f: any) => {
    if (String(f._id) === TASK) return chain(doc);
    if (neighbours[String(f._id)]) return chain({ order: neighbours[String(f._id)] });
    return chain(null);
  });
}

test('a status picked from a dropdown keeps the task where it is in the backlog', async (t) => {
  const doc = taskDoc({ parentTaskId: null, order: 'k' });
  stubStatusMove(t, doc);
  const res = mockRes();
  await moveTaskStatus(req({ params: { id: TASK }, body: { status: 'doing' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(doc.status, 'doing');
  assert.equal(doc.statusCategory, 'in_progress');
  assert.equal(doc.order, 'k'); // before the fix: 'n', the middle of the backlog
  assert.equal(doc.saved, 1);
});

test('a drag with neighbours still re-ranks between them', async (t) => {
  const A = '66f1999999999999999999aa';
  const B = '66f1999999999999999999bb';
  const doc = taskDoc({ parentTaskId: null, order: 'k' });
  stubStatusMove(t, doc, { [A]: 'b', [B]: 'd' });
  const res = mockRes();
  await moveTaskStatus(req({ params: { id: TASK }, body: { status: 'done', beforeTaskId: A, afterTaskId: B } }), res);
  assert.equal(res.statusCode, 200);
  assert.ok(doc.order > 'b' && doc.order < 'd', `rank ${doc.order} sits between its neighbours`);
  assert.ok((doc as any).completedAt instanceof Date, 'done stamps completedAt');
});
