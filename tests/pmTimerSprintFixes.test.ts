import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Task from '../src/models/Task';
import Sprint from '../src/models/Sprint';
import Project from '../src/models/Project';
import User from '../src/models/User';
import TimeLog from '../src/models/TimeLog';
import { startTimer } from '../src/controllers/timeLogs';
import { completeSprint } from '../src/controllers/sprints';

// Review fixes:
//  1. startTimer must not credit hours to a task from another project.
//  2. completeSprint closes the sprint and moves its unfinished work in ONE
//     transaction, and a second concurrent "complete" must not move tasks twice.
// Models are stubbed (no database), like pmFixes.test.ts.

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const ME = '66f1bbbbbbbbbbbbbbbbbbbb';
const PROJECT = '66f1dddddddddddddddddddd';
const OTHER_PROJECT_TASK = '66f1eeeeeeeeeeeeeeeeee99';
const TASK = '66f1eeeeeeeeeeeeeeeeee01';
const TASK_2 = '66f1eeeeeeeeeeeeeeeeee02';
const SPRINT = '66f1cccccccccccccccccc01';
const NEXT_SPRINT = '66f1cccccccccccccccccc02';

function chain(result: any): any {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'skip', 'populate', 'session']) p[m] = () => p;
  return p;
}
function mockRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}

// Quiet transactions for the tests that are not about transactions; the
// transaction tests below turn them on with a fake session.
const noTx = () => { process.env.MONGO_TRANSACTIONS = 'false'; };
const withTx = () => { delete process.env.MONGO_TRANSACTIONS; delete process.env.BILLING_TRANSACTIONS; };

// ── 1. startTimer: the task must belong to the named project ────────────────

const timerProject = { _id: PROJECT, workspaceId: WS, ownerId: ME, members: [], settings: { enableTimeTracking: true } };
const ownerReq = (body: any, params: any = {}): any => ({ workspaceId: WS, userId: ME, accountType: 'owner', params, body, query: {} });

function stubTimer(t: any, taskLookup: (filter: any) => any) {
  noTx();
  t.mock.method(Project, 'findOne', () => chain(timerProject));
  const taskFind = t.mock.method(Task, 'findOne', (f: any) => chain(taskLookup(f)));
  t.mock.method(TimeLog, 'findOne', () => chain(null));
  const create = t.mock.method(TimeLog, 'create', async (doc: any) => ({ _id: 'log1', ...doc }));
  return { taskFind, create };
}

test('timer: a taskId from ANOTHER project is refused and nothing is started', async (t) => {
  const { create } = stubTimer(t, (f) => (String(f.projectId) === PROJECT ? null : { _id: f._id }));
  const res = mockRes();
  await startTimer(ownerReq({ projectId: PROJECT, taskId: OTHER_PROJECT_TASK }), res);
  assert.equal(res.statusCode, 404);
  assert.match(res.body.message, /Task not found in that project/);
  assert.equal(create.mock.callCount(), 0, 'no TimeLog may be created');
});

test('timer: the lookup is scoped to the project and ignores deleted tasks', async (t) => {
  const { taskFind } = stubTimer(t, () => null);
  await startTimer(ownerReq({ projectId: PROJECT, taskId: TASK }), mockRes());
  const filter = taskFind.mock.calls[0].arguments[0];
  assert.equal(String(filter.projectId), PROJECT);
  assert.equal(filter.isDeleted, false);
});

test('timer: a task that belongs to the project still starts normally', async (t) => {
  const { create } = stubTimer(t, (f) => (String(f.projectId) === PROJECT ? { _id: TASK } : null));
  const res = mockRes();
  await startTimer(ownerReq({ projectId: PROJECT, taskId: TASK }), res);
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(create.mock.callCount(), 1);
  assert.equal(String(create.mock.calls[0].arguments[0].taskId), TASK);
});

test('timer: taskId alone (project derived from the task) still works, with no second lookup', async (t) => {
  const { taskFind, create } = stubTimer(t, () => ({ _id: TASK, projectId: PROJECT }));
  const res = mockRes();
  await startTimer(ownerReq({ taskId: TASK }), res);
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(taskFind.mock.callCount(), 1, 'the project came from the task, so it matches by definition');
  assert.equal(create.mock.callCount(), 1);
});

test('timer: no taskId at all is unaffected (general project time)', async (t) => {
  const { taskFind, create } = stubTimer(t, () => null);
  const res = mockRes();
  await startTimer(ownerReq({ projectId: PROJECT }), res);
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(taskFind.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 1);
});

// ── 2. completeSprint: one transaction, guarded close ────────────────────────

function sprintDoc(status = 'active') {
  return {
    _id: SPRINT, projectId: PROJECT, workspaceId: WS, teamId: null, status, name: 'Sprint 1',
    completedAt: null as any, saved: 0, async save() { this.saved += 1; return this; },
  };
}
const sprintProject = { _id: PROJECT, workspaceId: WS, ownerId: ME, members: [], settings: { enableSprints: true } };
const completeReq = (body: any): any => ({ workspaceId: WS, userId: ME, accountType: 'owner', params: { sprintId: SPRINT }, body, query: {} });

/** Two unfinished tasks and one finished one live in the sprint. */
function stubComplete(t: any, { modified = 1, failMove = false }: { modified?: number; failMove?: boolean } = {}) {
  const sprint = sprintDoc();
  t.mock.method(Sprint, 'findOne', (f: any) => chain(String(f._id) === SPRINT ? sprint : null));
  t.mock.method(Project, 'findOne', () => chain(sprintProject));
  t.mock.method(Project, 'findById', () => chain({ _id: PROJECT, activity: [], async save() { return this; } }));
  t.mock.method(Project, 'updateOne', () => chain({}));
  t.mock.method(User, 'findById', () => chain({ name: 'Asha' }));
  const close = t.mock.method(Sprint, 'updateOne', () => chain({ modifiedCount: modified }));
  t.mock.method(Task, 'find', (f: any) => chain(
    f.statusCategory
      ? [{ _id: TASK }, { _id: TASK_2 }]                                  // unfinished work items
      : [{ _id: 'd1', statusCategory: 'done', type: 'story', storyPoints: 5 }], // what is left in the sprint
  ));
  t.mock.method(Task, 'countDocuments', () => chain(0));
  const move = t.mock.method(Task, 'updateMany', () => (failMove ? Promise.reject(new Error('disk full')) : chain({})));
  return { sprint, close, move };
}

test('complete: closes the sprint with a guarded update and carries unfinished work to the backlog', async (t) => {
  noTx();
  const { sprint, close, move } = stubComplete(t);
  const res = mockRes();
  await completeSprint(completeReq({ carryOver: 'backlog' }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.carriedOver, 2);
  assert.equal(res.body.carriedTo, 'backlog');
  assert.equal(res.body.completedTasks, 1);
  assert.equal(res.body.sprint.status, 'completed');

  const [filter, set]: any[] = close.mock.calls[0].arguments;
  assert.equal(filter.status, 'active', 'the close is conditional on the sprint still being active');
  assert.equal(set.status, 'completed');
  assert.equal(sprint.saved, 0, 'closed via updateOne, not a save that a retry could turn into a no-op');
  assert.equal(move.mock.callCount(), 2, 'parents, then their subtasks');
  assert.equal(move.mock.calls[0].arguments[1].sprintId, null);
});

test('complete: a second concurrent "complete" gets 422 and moves nothing', async (t) => {
  noTx();
  const { move } = stubComplete(t, { modified: 0 }); // someone else closed it between our check and our write
  const res = mockRes();
  await completeSprint(completeReq({ carryOver: 'backlog' }), res);
  assert.equal(res.statusCode, 422);
  assert.match(res.body.message, /active sprint/);
  assert.equal(move.mock.callCount(), 0, 'tasks must not be moved by the loser of the race');
});

function fakeSession(log: string[]) {
  return {
    withTransaction: async (fn: () => Promise<void>) => {
      log.push('begin');
      try { await fn(); log.push('commit'); } catch (e) { log.push('abort'); throw e; }
    },
    endSession: async () => { log.push('end'); },
  };
}

test('complete: the sprint close and BOTH task moves share one transaction session', async (t) => {
  withTx();
  const log: string[] = [];
  const session = fakeSession(log);
  t.mock.method(mongoose, 'startSession', async () => session as any);
  const { close, move } = stubComplete(t);
  const res = mockRes();
  await completeSprint(completeReq({ carryOver: 'backlog' }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(close.mock.calls[0].arguments[2].session, session, 'sprint close is in the transaction');
  assert.equal(move.mock.calls[0].arguments[2].session, session, 'parent move is in the transaction');
  assert.equal(move.mock.calls[1].arguments[2].session, session, 'subtask move is in the transaction');
  assert.deepEqual(log, ['begin', 'commit', 'end']);
});

test('complete: if moving the tasks fails the transaction aborts and the caller does not get a success', async (t) => {
  withTx();
  const log: string[] = [];
  t.mock.method(mongoose, 'startSession', async () => fakeSession(log) as any);
  stubComplete(t, { failMove: true });
  const res = mockRes();
  await completeSprint(completeReq({ carryOver: 'backlog' }), res);
  assert.notEqual(res.statusCode, 200);
  assert.notEqual(res.statusCode, 422);
  assert.deepEqual(log, ['begin', 'abort', 'end'], 'aborted, so the sprint close is rolled back with it');
});

test('complete: carry-over to a planned sprint sends the work there', async (t) => {
  noTx();
  const { move } = stubComplete(t);
  const next = { _id: NEXT_SPRINT, name: 'Sprint 2', projectId: PROJECT, status: 'planned', teamId: null };
  const original = Sprint.findOne as any;
  t.mock.method(Sprint, 'findOne', (f: any) => {
    if (String(f._id) === NEXT_SPRINT) return chain(next);
    return original(f);
  });
  const res = mockRes();
  await completeSprint(completeReq({ carryOver: 'next', nextSprintId: NEXT_SPRINT }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(String(move.mock.calls[0].arguments[1].sprintId), NEXT_SPRINT);
  assert.equal(res.body.carriedTo.name, 'Sprint 2');
});
