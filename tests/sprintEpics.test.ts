import test from 'node:test';
import assert from 'node:assert/strict';
import { SprintScope, SprintScopeError } from '../src/services/sprintScope';

// An epic spans several sprints, so it is never itself sprint work - its
// stories are. The scope service refuses it before touching the database.

const SPRINT = '66f1aaaaaaaaaaaaaaaaaa01';

test('an epic cannot be added to a sprint', async () => {
  const scope = new SprintScope('66f1aaaaaaaaaaaaaaaaaa99', 'Tester');
  await assert.rejects(
    () => scope.move({ type: 'epic', key: 'TKO-1', sprintId: null }, SPRINT),
    (err: any) => err instanceof SprintScopeError && /spans several sprints/.test(err.message),
  );
});

test('a new epic cannot be created straight into a sprint either', async () => {
  const scope = new SprintScope('66f1aaaaaaaaaaaaaaaaaa99', 'Tester');
  await assert.rejects(
    () => scope.move({ type: 'epic', key: 'TKO-2' }, SPRINT, { isNew: true }),
    (err: any) => err instanceof SprintScopeError,
  );
});
