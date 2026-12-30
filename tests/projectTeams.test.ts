import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveTeamKey, resolveTeamChoice, projectTeam, projectHasTeams, TEAM_KEY_PATTERN,
} from '../src/services/projectTeams';
import { SprintScope } from '../src/services/sprintScope';
import { allocateTaskKey } from '../src/services/projectHelpers';
import Project from '../src/models/Project';
import { TASK_FILTER_KEYS } from '../src/services/taskFilters';

const T = (id: string, key: string) => ({ teamId: id, key, taskSeq: 0 });

test('team keys: one word keeps its letters, several words use initials', () => {
  assert.equal(deriveTeamKey('Tech', new Set()), 'TECH');
  assert.equal(deriveTeamKey('SEO', new Set()), 'SEO');
  assert.equal(deriveTeamKey('Marketing', new Set()), 'MARKET');
  assert.equal(deriveTeamKey('Search Engine Optimisation', new Set()), 'SEO');
});

test('team keys: a clash is resolved with a number, never reused', () => {
  const taken = new Set(['TECH']);
  assert.equal(deriveTeamKey('Tech', taken), 'TECH2');
  taken.add('TECH2');
  assert.equal(deriveTeamKey('Tech', taken), 'TECH3');
});

test('team keys: always satisfy the key pattern, even for odd names', () => {
  for (const n of ['  ', '123 go', 'A', 'Ünïcode Team', 'x'.repeat(40), '!!!']) {
    assert.match(deriveTeamKey(n, new Set()), TEAM_KEY_PATTERN, n);
  }
});

test('a project without teams stays team-less and rejects a teamId', () => {
  const p = { teams: [] };
  assert.equal(projectHasTeams(p), false);
  assert.deepEqual(resolveTeamChoice(p, undefined), { ok: true, team: null });
  const bad = resolveTeamChoice(p, 'abc');
  assert.equal(bad.ok, false);
});

test('a team is optional: nothing is picked for you, and an explicit pick must be on the project', () => {
  const one = { teams: [T('t1', 'TECH')] };
  const r1 = resolveTeamChoice(one, undefined);
  assert.deepEqual(r1, { ok: true, team: null });          // even with exactly one team

  const many = { teams: [T('t1', 'TECH'), T('t2', 'SEO')] };
  assert.deepEqual(resolveTeamChoice(many, undefined), { ok: true, team: null });
  const r3 = resolveTeamChoice(many, 't2');
  assert.ok(r3.ok && r3.team?.key === 'SEO');
});

test('a team that is not on the project is refused', () => {
  const r = resolveTeamChoice({ teams: [T('t1', 'TECH')] }, 'zzz');
  assert.ok(!r.ok && r.status === 400);
  assert.equal(projectTeam({ teams: [T('t1', 'TECH')] }, 'zzz'), null);
});

test('sprints are project-wide: work from any team can join any sprint', async () => {
  // A sprint that even carries a (legacy) team no longer refuses another team's work.
  const sprint: any = { _id: 's1', name: 'Sprint 3', teamId: 't1', status: 'planned' };
  const scope = new SprintScope('p1', 'tester');
  scope.prime(sprint);
  assert.equal(await scope.targetFor('s1', 't2'), sprint);   // a different team
  assert.equal(await scope.targetFor('s1', null), sprint);   // no team
  assert.equal(await scope.targetFor('s1', 't1'), sprint);   // same team
});

test('task keys run one sequence per project, whatever the team', async () => {
  const original = (Project as any).findByIdAndUpdate;
  let seq = 0;
  (Project as any).findByIdAndUpdate = () => ({ lean: async () => ({ key: 'WEB', taskSeq: ++seq }) });
  try {
    assert.equal(await allocateTaskKey('p1'), 'WEB-1');
    assert.equal(await allocateTaskKey('p1', 'techTeamId'), 'WEB-2');
    assert.equal(await allocateTaskKey('p1', 'seoTeamId'), 'WEB-3');
  } finally {
    (Project as any).findByIdAndUpdate = original;
  }
});

test('teamId is a known task filter key (saved views and exports share the list)', () => {
  assert.ok((TASK_FILTER_KEYS as readonly string[]).includes('teamId'));
});

import { missingTeamMembers, isLegacySprintIndexError } from '../src/services/projectTeams';

test('a person who joins a team is added to the project exactly once', () => {
  const onProject = [{ memberId: 'a' }, { memberId: 'b' }];
  assert.deepEqual(missingTeamMembers(['a', 'b', 'c', 'c', 'd'], onProject), ['c', 'd']);
  assert.deepEqual(missingTeamMembers(['a', 'b'], onProject), []);
  assert.deepEqual(missingTeamMembers([], onProject), []);
});

test('the legacy sprint index error is recognised, other duplicate keys are not', () => {
  assert.equal(isLegacySprintIndexError({ code: 11000, message: 'E11000 duplicate key error ... index: projectId_1_status_1 dup key' }), true);
  assert.equal(isLegacySprintIndexError({ code: 11000, message: 'E11000 ... index: projectId_1_teamId_1_status_1' }), false);
  assert.equal(isLegacySprintIndexError({ code: 500, message: 'projectId_1_status_1' }), false);
  assert.equal(isLegacySprintIndexError(null), false);
});
