import test from 'node:test';
import assert from 'node:assert/strict';
import Task from '../src/models/Task';
import Sprint from '../src/models/Sprint';
import Project from '../src/models/Project';
import TeamMember from '../src/models/TeamMember';
import User from '../src/models/User';
import TimeLog from '../src/models/TimeLog';
import { listTimeLogs } from '../src/controllers/timeLogs';
import { exportTimeLogs } from '../src/controllers/exports';
import { changeSprintScope } from '../src/controllers/sprints';

// Fixes from the review that need the controllers, with the models stubbed:
// Admins reading everyone's time, and the sprint scope endpoint going through
// SprintScope. (The rank fix is tested in projectManagement.test.ts.)

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const ME = '66f1bbbbbbbbbbbbbbbbbbbb';
const PROJECT = '66f1dddddddddddddddddddd';
const SPRINT = '66f1cccccccccccccccccc01';
const OTHER_SPRINT = '66f1cccccccccccccccccc02';
const TASK = '66f1eeeeeeeeeeeeeeeeee01';
const STORY = '66f1eeeeeeeeeeeeeeeeee02';
const SUB = '66f1eeeeeeeeeeeeeeeeee03';

function chain(result: any): any {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'skip', 'populate']) p[m] = () => p;
  return p;
}
function mockRes() {
  const r: any = { statusCode: 200, body: undefined, headers: {} };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  r.setHeader = (k: string, v: any) => { r.headers[k] = v; return r; };
  r.send = (b: any) => { r.body = b; return r; };
  return r;
}
const memberReq = (role: string, extra: Record<string, any> = {}): any => ({
  workspaceId: WS, userId: ME, accountType: 'member', params: {}, body: {}, query: {}, _role: role, ...extra,
});
function stubRole(t: any, accessLevel: string) {
  t.mock.method(TeamMember, 'findById', () => chain({ _id: ME, role: { accessLevel } }));
}

// ── Time entries: the owner and Admins read everyone's by default ─────────────

async function listFilter(t: any, req: any) {
  let seen: any = null;
  // castFilter() runs Model.find(filter).cast(); the list then finds and counts.
  t.mock.method(TimeLog, 'find', (f: any) => Object.assign(chain([]), { cast: () => f }));
  t.mock.method(TimeLog, 'countDocuments', (f: any) => { seen = f; return chain(0); });
  t.mock.method(TimeLog, 'aggregate', () => Promise.resolve([]) as any);
  const res = mockRes();
  await listTimeLogs(req, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return seen;
}

test('time list: an Admin with no memberId gets everyone\'s entries, not only their own', async (t) => {
  stubRole(t, 'Admin');
  const f = await listFilter(t, memberReq('Admin'));
  assert.equal(f.memberId, undefined);
  assert.equal(f.$and, undefined, 'no read restriction for an Admin');
});

test('time list: a plain member with no memberId still gets only their own', async (t) => {
  stubRole(t, 'Employee');
  const f = await listFilter(t, memberReq('Employee'));
  assert.equal(String(f.memberId), ME);
});

test('time list: the workspace owner gets everyone\'s', async (t) => {
  const f = await listFilter(t, { ...memberReq('owner'), accountType: 'owner' });
  assert.equal(f.memberId, undefined);
});

test('time export: an Admin\'s "everyone" export is not narrowed to their own entries', async (t) => {
  stubRole(t, 'Admin');
  let seen: any = null;
  // Over the row cap, so the export stops at the 413 — after building its filter.
  t.mock.method(TimeLog, 'countDocuments', (f: any) => { seen = f; return chain(10_000_000); });
  const res = mockRes();
  await exportTimeLogs(memberReq('Admin', { query: { from: '2026-09-01', to: '2026-09-30' } }), res);
  assert.equal(res.statusCode, 413);
  assert.equal(seen.memberId, undefined);

  t.mock.restoreAll();
  stubRole(t, 'Employee');
  t.mock.method(TimeLog, 'countDocuments', (f: any) => { seen = f; return chain(10_000_000); });
  await exportTimeLogs(memberReq('Employee', { query: { from: '2026-09-01', to: '2026-09-30' } }), mockRes());
  assert.equal(String(seen.memberId), ME);
});

// ── Sprint scope endpoint: one path, SprintScope's rules ─────────────────────

const project = { _id: PROJECT, workspaceId: WS, ownerId: ME, members: [], settings: { enableSprints: true } };
function sprintDoc(id: string, status: string, name: string) {
  return { _id: id, projectId: PROJECT, workspaceId: WS, status, name, scopeChanges: [] as any[], saved: 0, async save() { this.saved += 1; return this; } };
}
function taskDoc(over: Record<string, any>) {
  return { _id: TASK, key: 'WEB-1', type: 'story', sprintId: null, projectId: PROJECT, storyPoints: 3, saved: 0,
    async save() { this.saved += 1; return this; }, ...over };
}
/** Stubs for the endpoint; `tree` maps a parent id to its children. */
function stubScope(t: any, { target, sprints, task, tree = {}, epic = null, kids = [] }: any) {
  t.mock.method(Project, 'findOne', () => chain(project));
  t.mock.method(User, 'findById', () => chain({ name: 'Asha' }));
  t.mock.method(Sprint, 'findOne', (f: any) => chain(String(f._id) === String(target._id) ? target : sprints[String(f._id)] || null));
  // `epic` answers the epic lookup used by addChildrenOf; everything else gets `task`.
  t.mock.method(Task, 'findOne', (f: any) => chain(f?.type === 'epic' ? epic : task));
  // `kids` answers "the open stories under this epic" (a plain parentTaskId); a $in query is a descendants walk.
  t.mock.method(Task, 'find', (f: any) => (f.parentTaskId?.$in
    ? chain(f.parentTaskId.$in.flatMap((p: any) => tree[String(p)] || []))
    : chain(kids)));
  return t.mock.method(Task, 'updateMany', () => chain({}));
}
const ownerReq = (body: any): any => ({ workspaceId: WS, userId: ME, accountType: 'owner', params: { sprintId: SPRINT }, body, query: {} });

test('scope: a task still in a COMPLETED sprint is refused, not pulled out of its history', async (t) => {
  const target = sprintDoc(SPRINT, 'planned', 'Sprint 3');
  const done = sprintDoc(OTHER_SPRINT, 'completed', 'Sprint 1');
  const task = taskDoc({ sprintId: OTHER_SPRINT });
  stubScope(t, { target, sprints: { [OTHER_SPRINT]: done }, task });
  const res = mockRes();
  await changeSprintScope(ownerReq({ add: [TASK] }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.added, 0);
  assert.match(res.body.skipped[0].reason, /Sprint 1.*completed/);
  assert.equal(task.saved, 0);
  assert.equal(String(task.sprintId), OTHER_SPRINT);
});

test('scope: moving from the running sprint into another records the removal on the running one', async (t) => {
  const target = sprintDoc(SPRINT, 'planned', 'Sprint 3');
  const running = sprintDoc(OTHER_SPRINT, 'active', 'Sprint 2');
  const task = taskDoc({ sprintId: OTHER_SPRINT });
  stubScope(t, { target, sprints: { [OTHER_SPRINT]: running }, task });
  const res = mockRes();
  await changeSprintScope(ownerReq({ add: [TASK] }), res);
  assert.equal(res.body.added, 1);
  assert.equal(String(task.sprintId), SPRINT);
  assert.equal(task.saved, 1);
  assert.equal(running.scopeChanges.length, 1, 'the sprint it left records it');
  assert.equal(running.scopeChanges[0].action, 'removed');
  assert.equal(running.scopeChanges[0].points, 3);
  assert.equal(running.saved, 1);
  assert.equal(target.scopeChanges.length, 0, 'a planned sprint has no baseline to record against');
});

test('scope: adding to the running sprint records it there, once, and returns that sprint', async (t) => {
  const target = sprintDoc(SPRINT, 'active', 'Sprint 2');
  const task = taskDoc({});
  stubScope(t, { target, sprints: {}, task });
  const res = mockRes();
  await changeSprintScope(ownerReq({ add: [TASK] }), res);
  assert.equal(res.body.scopeTracked, true);
  assert.equal(target.scopeChanges.length, 1);
  assert.equal(target.scopeChanges[0].action, 'added');
  assert.equal(target.saved, 1, 'saved once — the loaded sprint and SprintScope share one document');
  assert.equal(res.body.sprint, target);
});

test('scope: an epic itself is refused - it spans sprints, only its stories are sprint work', async (t) => {
  const target = sprintDoc(SPRINT, 'active', 'Sprint 2');
  const epic = taskDoc({ type: 'epic', key: 'WEB-1', storyPoints: null });
  const updates = stubScope(t, {
    target, sprints: {}, task: epic,
    tree: { [TASK]: [{ _id: STORY, parentTaskId: TASK, type: 'story', storyPoints: 5 }] },
  });
  const res = mockRes();
  await changeSprintScope(ownerReq({ add: [TASK] }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.added, 0);
  assert.match(res.body.skipped[0].reason, /WEB-1 spans several sprints.*add its stories instead/);
  assert.equal(epic.saved, 0);
  assert.equal(epic.sprintId, null);
  assert.equal(updates.mock.calls.length, 0, 'nothing under it was moved either');
  assert.equal(target.scopeChanges.length, 0);
});

test("scope: addChildrenOf moves an epic's open stories (and their subtasks) but never the epic", async (t) => {
  const target = sprintDoc(SPRINT, 'active', 'Sprint 2');
  const epic = taskDoc({ type: 'epic', key: 'WEB-1', storyPoints: null });
  const story = taskDoc({ _id: STORY, key: 'WEB-2', type: 'story', parentTaskId: TASK, storyPoints: 5 });
  const updates = stubScope(t, {
    target, sprints: {}, task: epic, epic, kids: [story],
    tree: { [STORY]: [{ _id: SUB, parentTaskId: STORY, type: 'subtask', storyPoints: 2 }] },
  });
  const res = mockRes();
  await changeSprintScope(ownerReq({ addChildrenOf: [TASK] }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.added, 1);
  assert.deepEqual(res.body.addedKeys, ['WEB-2']);
  assert.deepEqual(res.body.epicsWithNothing, []);
  assert.equal(String(story.sprintId), SPRINT);
  assert.equal(story.saved, 1);
  assert.equal(epic.saved, 0, 'the epic stays in the backlog');
  assert.deepEqual(updates.mock.calls[0].arguments[0]._id.$in.map(String), [SUB], "the story's subtask goes with it");
  assert.equal(target.scopeChanges[0].points, 5, 'counted once: the story covers its subtask');
});

test('scope: addChildrenOf on an epic with no open stories reports it instead of failing', async (t) => {
  const target = sprintDoc(SPRINT, 'planned', 'Sprint 3');
  const epic = taskDoc({ type: 'epic', key: 'WEB-1', storyPoints: null });
  stubScope(t, { target, sprints: {}, task: epic, epic, kids: [] });
  const res = mockRes();
  await changeSprintScope(ownerReq({ addChildrenOf: [TASK] }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.added, 0);
  assert.deepEqual(res.body.epicsWithNothing, ['WEB-1']);
});

test('scope: a lone subtask is refused, and removing works through the same path', async (t) => {
  const target = sprintDoc(SPRINT, 'active', 'Sprint 2');
  const sub = taskDoc({ type: 'subtask', key: 'WEB-9', sprintId: SPRINT });
  stubScope(t, { target, sprints: {}, task: sub });
  let res = mockRes();
  await changeSprintScope(ownerReq({ remove: [TASK] }), res);
  assert.equal(res.body.removed, 0);
  assert.match(res.body.skipped[0].reason, /WEB-9 follows its parent's sprint — remove the parent/);

  t.mock.restoreAll();
  const story = taskDoc({ sprintId: SPRINT });
  const target2 = sprintDoc(SPRINT, 'active', 'Sprint 2');
  stubScope(t, { target: target2, sprints: {}, task: story });
  res = mockRes();
  await changeSprintScope(ownerReq({ remove: [TASK] }), res);
  assert.equal(res.body.removed, 1);
  assert.equal(story.sprintId, null);
  assert.equal(target2.scopeChanges[0].action, 'removed');
});

test('scope: a completed target sprint is still a 422', async (t) => {
  stubScope(t, { target: sprintDoc(SPRINT, 'completed', 'Sprint 1'), sprints: {}, task: taskDoc({}) });
  const res = mockRes();
  await changeSprintScope(ownerReq({ add: [TASK] }), res);
  assert.equal(res.statusCode, 422);
});
