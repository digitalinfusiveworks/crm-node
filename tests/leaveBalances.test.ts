import test from 'node:test';
import assert from 'node:assert/strict';
import LeaveType from '../src/models/LeaveType';
import LeaveBalance from '../src/models/LeaveBalance';
import TeamMember from '../src/models/TeamMember';
import {
  initialAllocation,
  computeMissingSeeds,
  insertMissingBalances,
  ensureBalancesForMember,
  ensureBalancesForType,
  repairMissingLeaveBalances,
} from '../src/services/leaveBalanceService';

// Leave balances must exist for every (member x active leave type). These tests
// pin the bug where a member who was still `pending` when leave types were added
// (or who was reactivated) ended up with no balance for them and the Leave page
// showed "0 / 0". Models are stubbed, no database is needed.

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const ANANT = '66f1bbbbbbbbbbbbbbbbbbbb';
const OTHER = '66f1cccccccccccccccccccc';

const T_EARNED = { _id: 'te', name: 'Earned Leave', daysPerYear: 12, isSystemDefault: true };
const T_CL = { _id: 'tc', name: 'Casual Leave', daysPerYear: 6, isSystemDefault: false, creditMode: 'yearly' };
const T_SL = { _id: 'ts', name: 'Sick Leave', daysPerYear: 12, isSystemDefault: false, creditMode: 'yearly' };
const T_MAT = { _id: 'tm', name: 'Maternity Leave', daysPerYear: 182, isSystemDefault: false };

function chain(result: any) {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'populate']) p[m] = () => p;
  return p;
}

// ── Pure rules ───────────────────────────────────────────────────────────────

test('initialAllocation: monthly types start at 0, all-at-once types get their full quota', () => {
  assert.equal(initialAllocation({ name: 'Casual Leave', daysPerYear: 12 }), 0);
  assert.equal(initialAllocation({ name: 'Sick Leave', daysPerYear: 24, creditMode: 'monthly' }), 0);
  assert.equal(initialAllocation({ name: 'Flexi Leave', daysPerYear: 5, creditMode: 'flexi' }), 5);
  assert.equal(initialAllocation(T_EARNED), 0);
  assert.equal(initialAllocation(T_CL), 6);
  assert.equal(initialAllocation(T_MAT), 182);
});

test('computeMissingSeeds: only returns the pairs that do not exist yet', () => {
  const seeds = computeMissingSeeds({
    workspaceId: WS,
    year: 2026,
    memberIds: [ANANT],
    types: [T_EARNED, T_CL, T_SL],
    existingKeys: new Set([`${ANANT}|te`]), // Anant already has Earned Leave
  });
  assert.deepEqual(seeds.map((s) => s.leaveTypeId), ['tc', 'ts']);
  assert.deepEqual(seeds.map((s) => s.allocated), [6, 12]);
  assert.ok(seeds.every((s) => s.year === 2026 && s.teamMemberId === ANANT));
});

test('computeMissingSeeds: nothing missing means nothing to create', () => {
  const seeds = computeMissingSeeds({
    workspaceId: WS,
    year: 2026,
    memberIds: [ANANT],
    types: [T_CL],
    existingKeys: new Set([`${ANANT}|tc`]),
  });
  assert.equal(seeds.length, 0);
});

// ── insertMissingBalances ────────────────────────────────────────────────────

test('insertMissingBalances: upserts with $setOnInsert so an existing balance is never overwritten', async (t) => {
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async () => ({ upsertedCount: 1 }));
  const n = await insertMissingBalances([
    { workspaceId: WS, teamMemberId: ANANT, leaveTypeId: 'tc', year: 2026, allocated: 6 },
  ]);
  assert.equal(n, 1);
  const op = (bulk.mock.calls[0].arguments[0] as any[])[0].updateOne;
  assert.equal(op.upsert, true);
  assert.deepEqual(op.filter, { teamMemberId: ANANT, leaveTypeId: 'tc', year: 2026 });
  assert.equal(op.update.$setOnInsert.allocated, 6);
  assert.equal(op.update.$setOnInsert.used, 0);
  assert.equal(op.update.$set, undefined); // never touches an existing doc
});

test('insertMissingBalances: a duplicate-key race with another writer is harmless', async (t) => {
  t.mock.method(LeaveBalance, 'bulkWrite', async () => {
    throw Object.assign(new Error('E11000'), { code: 11000 });
  });
  const log = t.mock.method(console, 'error', () => {});
  const n = await insertMissingBalances([
    { workspaceId: WS, teamMemberId: ANANT, leaveTypeId: 'tc', year: 2026, allocated: 6 },
  ]);
  assert.equal(n, 0);
  assert.equal(log.mock.callCount(), 0); // not reported as an error
});

test('insertMissingBalances: a real failure is logged (no longer swallowed) and does not throw', async (t) => {
  t.mock.method(LeaveBalance, 'bulkWrite', async () => {
    throw new Error('connection lost');
  });
  const log = t.mock.method(console, 'error', () => {});
  const n = await insertMissingBalances([
    { workspaceId: WS, teamMemberId: ANANT, leaveTypeId: 'tc', year: 2026, allocated: 6 },
  ]);
  assert.equal(n, 0);
  assert.equal(log.mock.callCount(), 1);
});

test('insertMissingBalances: empty input makes no database call', async (t) => {
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async () => ({ upsertedCount: 0 }));
  assert.equal(await insertMissingBalances([]), 0);
  assert.equal(bulk.mock.callCount(), 0);
});

// ── ensureBalancesForMember ──────────────────────────────────────────────────

test('ensureBalancesForMember: a member with only Earned Leave gets every other active type', async (t) => {
  t.mock.method(LeaveType, 'find', () => chain([T_EARNED, T_CL, T_SL, T_MAT]));
  t.mock.method(LeaveBalance, 'find', () => chain([{ leaveTypeId: 'te' }]));
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async (ops: any[]) => ({ upsertedCount: ops.length }));

  const created = await ensureBalancesForMember(WS, ANANT, 2026);

  assert.equal(created, 3);
  const ops = bulk.mock.calls[0].arguments[0] as any[];
  assert.deepEqual(ops.map((o) => o.updateOne.filter.leaveTypeId), ['tc', 'ts', 'tm']);
  assert.deepEqual(ops.map((o) => o.updateOne.update.$setOnInsert.allocated), [6, 12, 182]);
});

test('ensureBalancesForMember: a complete member costs no writes', async (t) => {
  t.mock.method(LeaveType, 'find', () => chain([T_EARNED, T_CL]));
  t.mock.method(LeaveBalance, 'find', () => chain([{ leaveTypeId: 'te' }, { leaveTypeId: 'tc' }]));
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async () => ({ upsertedCount: 0 }));
  assert.equal(await ensureBalancesForMember(WS, ANANT, 2026), 0);
  assert.equal(bulk.mock.callCount(), 0);
});

// ── ensureBalancesForType (Anant's exact scenario) ───────────────────────────

test('ensureBalancesForType: a PENDING member is included when a new leave type is added', async (t) => {
  t.mock.method(LeaveType, 'findOne', () => chain(T_CL));
  const find = t.mock.method(TeamMember, 'find', () => chain([{ _id: ANANT }, { _id: OTHER }]));
  t.mock.method(LeaveBalance, 'find', () => chain([{ teamMemberId: OTHER }])); // OTHER already has it
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async (ops: any[]) => ({ upsertedCount: ops.length }));

  const created = await ensureBalancesForType(WS, 'tc', 2026);

  // The old code only looked at status "active", which skipped pending members like Anant.
  const filter = find.mock.calls[0].arguments[0] as any;
  assert.deepEqual(filter.status, { $in: ['active', 'pending'] });
  assert.deepEqual(filter.isDeleted, { $ne: true });

  assert.equal(created, 1);
  const ops = bulk.mock.calls[0].arguments[0] as any[];
  assert.equal(ops[0].updateOne.filter.teamMemberId, ANANT);
  assert.equal(ops[0].updateOne.update.$setOnInsert.allocated, 6);
});

test('ensureBalancesForType: unknown type or empty workspace does nothing', async (t) => {
  t.mock.method(LeaveType, 'findOne', () => chain(null));
  t.mock.method(TeamMember, 'find', () => chain([{ _id: ANANT }]));
  t.mock.method(LeaveBalance, 'find', () => chain([]));
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async () => ({ upsertedCount: 0 }));
  assert.equal(await ensureBalancesForType(WS, 'missing', 2026), 0);
  assert.equal(bulk.mock.callCount(), 0);
});

// ── repairMissingLeaveBalances (the safety net) ──────────────────────────────

test('repairMissingLeaveBalances: heals a member who has only Earned Leave, leaves complete members alone', async (t) => {
  t.mock.method(LeaveType, 'distinct', async () => [WS]);
  t.mock.method(LeaveType, 'find', () => chain([T_EARNED, T_CL, T_SL]));
  t.mock.method(TeamMember, 'find', () => chain([{ _id: ANANT }, { _id: OTHER }]));
  t.mock.method(LeaveBalance, 'find', () =>
    chain([
      { teamMemberId: ANANT, leaveTypeId: 'te' }, // Anant: Earned only
      { teamMemberId: OTHER, leaveTypeId: 'te' },
      { teamMemberId: OTHER, leaveTypeId: 'tc' },
      { teamMemberId: OTHER, leaveTypeId: 'ts' }, // OTHER is complete
    ]),
  );
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async (ops: any[]) => ({ upsertedCount: ops.length }));
  t.mock.method(console, 'log', () => {});

  const res = await repairMissingLeaveBalances(2026);

  assert.deepEqual(res, { workspaces: 1, created: 2 });
  const ops = bulk.mock.calls[0].arguments[0] as any[];
  assert.ok(ops.every((o) => o.updateOne.filter.teamMemberId === ANANT));
  assert.deepEqual(ops.map((o) => o.updateOne.filter.leaveTypeId), ['tc', 'ts']);
});

test('repairMissingLeaveBalances: when everything exists it writes nothing', async (t) => {
  t.mock.method(LeaveType, 'distinct', async () => [WS]);
  t.mock.method(LeaveType, 'find', () => chain([T_CL]));
  t.mock.method(TeamMember, 'find', () => chain([{ _id: ANANT }]));
  t.mock.method(LeaveBalance, 'find', () => chain([{ teamMemberId: ANANT, leaveTypeId: 'tc' }]));
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async () => ({ upsertedCount: 0 }));
  assert.deepEqual(await repairMissingLeaveBalances(2026), { workspaces: 1, created: 0 });
  assert.equal(bulk.mock.callCount(), 0);
});

test('repairMissingLeaveBalances: a workspace with no members or no types is skipped', async (t) => {
  t.mock.method(LeaveType, 'distinct', async () => [WS]);
  t.mock.method(LeaveType, 'find', () => chain([T_CL]));
  t.mock.method(TeamMember, 'find', () => chain([]));
  t.mock.method(LeaveBalance, 'find', () => chain([]));
  const bulk = t.mock.method(LeaveBalance, 'bulkWrite', async () => ({ upsertedCount: 0 }));
  assert.deepEqual(await repairMissingLeaveBalances(2026), { workspaces: 1, created: 0 });
  assert.equal(bulk.mock.callCount(), 0);
});
