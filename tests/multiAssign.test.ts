import test from 'node:test';
import assert from 'node:assert/strict';
import { taskAssigneePairs, setTaskAssignees, setTaskPeople, taskOtherPeople } from '../src/services/projectHelpers';

// A task can have several assignees. assigneeId/assigneeModel always mirror the
// first one, so boards, the Unassigned filter, exports and reminders keep working.

const A = '66f1aaaaaaaaaaaaaaaaaa01';
const B = '66f1aaaaaaaaaaaaaaaaaa02';
const C = '66f1aaaaaaaaaaaaaaaaaa03';

test('a task from before multi-assign reads as a list of one', () => {
  const pairs = taskAssigneePairs({ assigneeId: A, assigneeModel: 'TeamMember', assignees: [] });
  assert.deepEqual(pairs.map((p) => String(p.id)), [A]);
  assert.equal(pairs[0].model, 'TeamMember');
});

test('the primary comes first and nobody is listed twice', () => {
  const pairs = taskAssigneePairs({
    assigneeId: A, assigneeModel: 'TeamMember',
    assignees: [
      { memberId: A, memberModel: 'TeamMember' },
      { memberId: B, memberModel: 'User' },
    ],
  });
  assert.deepEqual(pairs.map((p) => String(p.id)), [A, B]);
  assert.equal(pairs[1].model, 'User');
});

test('an unassigned task has no assignees', () => {
  assert.deepEqual(taskAssigneePairs({ assigneeId: null, assignees: [] }), []);
  assert.deepEqual(taskAssigneePairs({}), []);
});

test('setTaskAssignees keeps the primary in sync with the first person', () => {
  const task: any = {};
  setTaskAssignees(task, [{ id: B, model: 'User' }, { id: C, model: 'TeamMember' }]);
  assert.equal(String(task.assigneeId), B);
  assert.equal(task.assigneeModel, 'User');
  assert.deepEqual(task.assignees.map((a: any) => String(a.memberId)), [B, C]);
});

test('removing everyone clears the primary too', () => {
  const task: any = { assigneeId: A, assigneeModel: 'TeamMember', assignees: [{ memberId: A, memberModel: 'TeamMember' }] };
  setTaskAssignees(task, []);
  assert.equal(task.assigneeId, null);
  assert.equal(task.assigneeModel, null);
  assert.deepEqual(task.assignees, []);
});

test('removing the primary promotes the next person', () => {
  const task: any = {};
  setTaskAssignees(task, [{ id: A, model: 'TeamMember' }, { id: B, model: 'TeamMember' }]);
  setTaskAssignees(task, taskAssigneePairs(task).slice(1));
  assert.equal(String(task.assigneeId), B);
});

// ── Main person + everyone else ─────────────────────────────────────────────

test('setTaskPeople: the main person comes first, the others follow, nobody is listed twice', () => {
  const task: any = {};
  setTaskPeople(task, { id: A, model: 'TeamMember' }, [{ id: B, model: 'User' }, { id: A, model: 'TeamMember' }, { id: C, model: 'TeamMember' }]);
  assert.equal(String(task.assigneeId), A);
  assert.deepEqual(task.assignees.map((x: any) => String(x.memberId)), [A, B, C]);
});

test('setTaskPeople: a task can have no main person yet but still have others', () => {
  const task: any = {};
  setTaskPeople(task, null, [{ id: B, model: 'TeamMember' }]);
  assert.equal(task.assigneeId, null);
  assert.equal(task.assigneeModel, null);
  assert.deepEqual(taskAssigneePairs(task).map((p) => String(p.id)), [B]);
  assert.deepEqual(taskOtherPeople(task).map((p) => String(p.id)), [B]);   // with no main person, everyone is an "other"
});

test('taskOtherPeople: everyone except the main person', () => {
  const task: any = {};
  setTaskPeople(task, { id: A, model: 'TeamMember' }, [{ id: B, model: 'TeamMember' }, { id: C, model: 'TeamMember' }]);
  assert.deepEqual(taskOtherPeople(task).map((p) => String(p.id)), [B, C]);
});

test('changing only the main person keeps the others', () => {
  const task: any = {};
  setTaskPeople(task, { id: A, model: 'TeamMember' }, [{ id: B, model: 'TeamMember' }]);
  setTaskPeople(task, { id: C, model: 'TeamMember' }, taskOtherPeople(task));   // what the assign endpoint does when otherAssigneeIds is left out
  assert.equal(String(task.assigneeId), C);
  assert.deepEqual(taskOtherPeople(task).map((p) => String(p.id)), [B]);
});
