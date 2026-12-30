import test from 'node:test';
import assert from 'node:assert/strict';
import { timerRunsInStatus } from '../src/services/autoTimer';
import { PROJECT_TEMPLATES } from '../src/config/projectTemplates';
import { seedStatusesFor } from '../src/config/projectTemplates';

// The clock runs while a task is In Progress and stops everywhere else.

const col = (key: string, category: string) => ({ key, category });

test('In Progress runs the clock', () => {
  assert.equal(timerRunsInStatus(col('in_progress', 'in_progress')), true);
});

test('Backlog / To Do do not run it', () => {
  assert.equal(timerRunsInStatus(col('backlog', 'todo')), false);
  assert.equal(timerRunsInStatus(col('todo', 'todo')), false);
  assert.equal(timerRunsInStatus(col('proposed', 'todo')), false);
});

test('In Review stops it, even though it is an in-progress column', () => {
  assert.equal(timerRunsInStatus(col('in_review', 'in_progress')), false);
});

test('QA Done and In Stage (after review) do not run it', () => {
  assert.equal(timerRunsInStatus(col('qa_done', 'in_progress')), false);
  assert.equal(timerRunsInStatus(col('in_stage', 'in_progress')), false);
});

test('finished columns never run it', () => {
  for (const key of ['in_prod', 'cancelled', 'completed', 'done']) assert.equal(timerRunsInStatus(col(key, 'done')), false, key);
});

test('a custom in-progress column runs it', () => {
  assert.equal(timerRunsInStatus(col('designing', 'in_progress')), true);
});

test('an unknown column (deleted status) does not', () => {
  assert.equal(timerRunsInStatus(undefined), false);
  assert.equal(timerRunsInStatus(null), false);
});

test('in both seeded templates exactly the plain In Progress column runs the clock', () => {
  for (const template of PROJECT_TEMPLATES) {
    const running = seedStatusesFor(template).filter((s) => timerRunsInStatus(s)).map((s) => s.key);
    assert.deepEqual(running, ['in_progress'], template);
  }
});
