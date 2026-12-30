import test from 'node:test';
import assert from 'node:assert/strict';
import EmployeeTeam from '../src/models/EmployeeTeam';
import TeamMember from '../src/models/TeamMember';
import {
  listTeams, createTeam, updateTeam, deleteTeam, addTeamMembers, removeTeamMember,
} from '../src/controllers/employeeTeams';

// Employee Teams — every endpoint branch with the models stubbed (no database).

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const ME = '66f1bbbbbbbbbbbbbbbbbbbb';
const EMP1 = '66f1cccccccccccccccccccc';
const EMP2 = '66f1dddddddddddddddddddd';
const TEAM = '66f1eeeeeeeeeeeeeeeeeeee';

/** A thenable that also exposes the chainable query methods the controller uses. */
function chain(result: any) {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'populate', 'collation']) p[m] = () => p;
  return p;
}
function mockRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}
const ownerReq = (extra: Record<string, any> = {}): any => ({ workspaceId: WS, userId: ME, accountType: 'owner', query: {}, body: {}, params: {}, ...extra });
const memberReq = (extra: Record<string, any> = {}): any => ({ ...ownerReq(extra), accountType: 'member' });
const teamRow = (over: Record<string, any> = {}) => ({
  _id: TEAM, workspaceId: WS, name: 'Sales North', description: '',
  members: [{ _id: EMP1, name: 'Asha' }], isDeleted: false, ...over,
});

test('GET /teams: owner sees every team, soft-deleted members are dropped and counted out', async (t) => {
  const find = t.mock.method(EmployeeTeam, 'find', () => chain([teamRow({ members: [{ _id: EMP1, name: 'Asha' }, null] })]));
  const res = mockRes();
  await listTeams(ownerReq(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.teams.length, 1);
  assert.equal(res.body.teams[0].memberCount, 1);
  assert.deepEqual(res.body.teams[0].members, [{ _id: EMP1, name: 'Asha' }]);
  assert.equal((find.mock.calls[0].arguments[0] as any).members, undefined, 'owner is not restricted to own teams');
});

test('GET /teams: a non-admin member only gets the teams they belong to', async (t) => {
  t.mock.method(TeamMember, 'findById', () => chain({ _id: ME, role: { accessLevel: 'Executive' } }));
  const find = t.mock.method(EmployeeTeam, 'find', () => chain([]));
  await listTeams(memberReq(), mockRes());
  assert.equal((find.mock.calls[0].arguments[0] as any).members, ME);
});

test('GET /teams: an Admin-accessLevel member sees all teams', async (t) => {
  t.mock.method(TeamMember, 'findById', () => chain({ _id: ME, role: { accessLevel: 'Admin' } }));
  const find = t.mock.method(EmployeeTeam, 'find', () => chain([]));
  await listTeams(memberReq(), mockRes());
  assert.equal((find.mock.calls[0].arguments[0] as any).members, undefined);
});

test('POST /teams: name is required and length-capped, before any DB write', async (t) => {
  const create = t.mock.method(EmployeeTeam, 'create', async () => ({}));
  let res = mockRes();
  await createTeam(ownerReq({ body: { name: '   ' } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /name is required/);
  res = mockRes();
  await createTeam(ownerReq({ body: { name: 'x'.repeat(81) } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(create.mock.callCount(), 0);
});

test('POST /teams: memberIds must be valid ids of employees in this workspace', async (t) => {
  t.mock.method(EmployeeTeam, 'create', async () => ({ _id: TEAM }));
  let res = mockRes();
  await createTeam(ownerReq({ body: { name: 'A', memberIds: 'nope' } }), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await createTeam(ownerReq({ body: { name: 'A', memberIds: ['not-an-id'] } }), res);
  assert.match(res.body.message, /invalid id/);
  t.mock.method(TeamMember, 'countDocuments', async () => 1); // one of two found → other tenant / deleted
  res = mockRes();
  await createTeam(ownerReq({ body: { name: 'A', memberIds: [EMP1, EMP2] } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /not found in this workspace/);
});

test('POST /teams: creates with de-duplicated members and returns the populated team', async (t) => {
  const count = t.mock.method(TeamMember, 'countDocuments', async () => 2);
  const create = t.mock.method(EmployeeTeam, 'create', async () => ({ _id: TEAM }));
  t.mock.method(EmployeeTeam, 'findOne', () => chain(teamRow()));
  const res = mockRes();
  await createTeam(ownerReq({ body: { name: '  Sales North ', description: ' d ', memberIds: [EMP1, EMP2, EMP1] } }), res);
  assert.equal(res.statusCode, 201);
  const arg = create.mock.calls[0].arguments[0] as any;
  assert.equal(arg.name, 'Sales North');
  assert.equal(arg.description, 'd');
  assert.deepEqual(arg.members, [EMP1, EMP2]);
  assert.deepEqual((count.mock.calls[0].arguments[0] as any).invitedBy, WS, 'membership check is workspace-scoped');
  assert.equal(res.body.team.name, 'Sales North');
});

test('POST /teams: duplicate name is a 409', async (t) => {
  t.mock.method(EmployeeTeam, 'create', async () => { throw Object.assign(new Error('dup'), { code: 11000 }); });
  const res = mockRes();
  await createTeam(ownerReq({ body: { name: 'Sales North' } }), res);
  assert.equal(res.statusCode, 409);
});

test('PUT /teams/:id: renames; empty/blank name, no fields, bad id and unknown team are rejected', async (t) => {
  const upd = t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => ({ _id: TEAM }));
  t.mock.method(EmployeeTeam, 'findOne', () => chain(teamRow({ name: 'Renamed' })));
  let res = mockRes();
  await updateTeam(ownerReq({ params: { id: TEAM }, body: { name: ' Renamed ' } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual((upd.mock.calls[0].arguments[1] as any).$set, { name: 'Renamed' });
  assert.equal(res.body.team.name, 'Renamed');

  res = mockRes();
  await updateTeam(ownerReq({ params: { id: TEAM }, body: { name: '  ' } }), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await updateTeam(ownerReq({ params: { id: TEAM }, body: {} }), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await updateTeam(ownerReq({ params: { id: 'zzz' }, body: { name: 'A' } }), res);
  assert.equal(res.statusCode, 404);

  t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => null);
  res = mockRes();
  await updateTeam(ownerReq({ params: { id: TEAM }, body: { name: 'A' } }), res);
  assert.equal(res.statusCode, 404);
});

test('PUT /teams/:id: renaming onto an existing name is a 409', async (t) => {
  t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => { throw Object.assign(new Error('dup'), { code: 11000 }); });
  const res = mockRes();
  await updateTeam(ownerReq({ params: { id: TEAM }, body: { name: 'Taken' } }), res);
  assert.equal(res.statusCode, 409);
});

test('DELETE /teams/:id: soft-deletes inside the workspace; unknown team is 404', async (t) => {
  const upd = t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => ({ _id: TEAM }));
  let res = mockRes();
  await deleteTeam(ownerReq({ params: { id: TEAM } }), res);
  assert.equal(res.statusCode, 200);
  const [filter, update] = upd.mock.calls[0].arguments as any[];
  assert.equal(filter.workspaceId, WS);
  assert.equal(update.$set.isDeleted, true);
  assert.ok(update.$set.deletedAt instanceof Date);

  t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => null);
  res = mockRes();
  await deleteTeam(ownerReq({ params: { id: TEAM } }), res);
  assert.equal(res.statusCode, 404);
});

test('POST /teams/:id/members: adds with $addToSet, requires at least one valid workspace employee', async (t) => {
  const upd = t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => ({ _id: TEAM }));
  t.mock.method(EmployeeTeam, 'findOne', () => chain(teamRow()));
  t.mock.method(TeamMember, 'countDocuments', async () => 2);
  let res = mockRes();
  await addTeamMembers(ownerReq({ params: { id: TEAM }, body: { memberIds: [EMP1, EMP2] } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual((upd.mock.calls[0].arguments[1] as any).$addToSet, { members: { $each: [EMP1, EMP2] } });

  res = mockRes();
  await addTeamMembers(ownerReq({ params: { id: TEAM }, body: { memberIds: [] } }), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await addTeamMembers(ownerReq({ params: { id: TEAM }, body: {} }), res);
  assert.equal(res.statusCode, 400);

  t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => null);
  res = mockRes();
  await addTeamMembers(ownerReq({ params: { id: TEAM }, body: { memberIds: [EMP1, EMP2] } }), res);
  assert.equal(res.statusCode, 404);
});

test('DELETE /teams/:id/members/:memberId: pulls the member; bad ids and unknown team handled', async (t) => {
  const upd = t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => ({ _id: TEAM }));
  t.mock.method(EmployeeTeam, 'findOne', () => chain(teamRow({ members: [] })));
  let res = mockRes();
  await removeTeamMember(ownerReq({ params: { id: TEAM, memberId: EMP1 } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual((upd.mock.calls[0].arguments[1] as any).$pull, { members: EMP1 });
  assert.equal(res.body.team.memberCount, 0);

  res = mockRes();
  await removeTeamMember(ownerReq({ params: { id: TEAM, memberId: 'bad' } }), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await removeTeamMember(ownerReq({ params: { id: 'bad', memberId: EMP1 } }), res);
  assert.equal(res.statusCode, 404);

  t.mock.method(EmployeeTeam, 'findOneAndUpdate', async () => null);
  res = mockRes();
  await removeTeamMember(ownerReq({ params: { id: TEAM, memberId: EMP1 } }), res);
  assert.equal(res.statusCode, 404);
});
