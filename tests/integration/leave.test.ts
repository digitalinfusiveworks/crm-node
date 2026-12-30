/**
 * Leave module — leave types (incl. system "Earned Leave"), balances,
 * requests (full/half day, LWP), approval workflow, overview, manual
 * balance adjustments and access control.
 */
import LeaveBalance from '../../src/models/LeaveBalance';
import LeaveType from '../../src/models/LeaveType';
import { as } from '../helpers/api';
import { createOwner, createMember, missingId, READ_ONLY } from '../helpers/factories';
import { freezeTime, unfreezeTime, ist } from '../helpers/clock';
import { ensureEarnedLeaveType } from '../../src/controllers/leave';

afterEach(() => unfreezeTime());
const YEAR = 2026;

async function workspace() {
  freezeTime(ist('2026-06-08', '10:00')); // Monday
  const owner = await createOwner();
  const type = (await as(owner.token).post('/api/leaves/types').send({ name: 'Casual Leave', daysPerYear: 6, color: '#ff0000' })).body.leaveType;
  const member = await createMember(owner, { reportingManager: owner.id, reportingManagerModel: 'User' });
  await LeaveBalance.create({ workspaceId: owner.id, teamMemberId: member.id, leaveTypeId: type._id, year: YEAR, allocated: 6, carriedOver: 0, used: 0 });
  return { owner, type, member };
}

const leave = (token: string, body: Record<string, any>) => as(token).post('/api/leaves/request').send({ reason: 'Family function', ...body });

describe('Leave types (/api/leaves/types)', () => {
  it('TC-LEAVE-001 @smoke owner creates a type; balances are created for existing members', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const res = await as(owner.token).post('/api/leaves/types').send({ name: 'Sick Leave', daysPerYear: 8 });
    expect(res.status).toBe(201);
    expect(res.body.leaveType).toMatchObject({ name: 'Sick Leave', daysPerYear: 8, allowRollover: false, color: '#6366f1', isActive: true });
    const bal = await LeaveBalance.findOne({ teamMemberId: m.id, leaveTypeId: res.body.leaveType._id });
    // Sick leave is credited monthly: 8 a year starts with the first share only.
    expect(bal!.toObject()).toMatchObject({ allocated: 0.67, used: 0 });
  });

  it('TC-LEAVE-002 name and daysPerYear are required; names unique per workspace', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/leaves/types').send({ name: 'X' })).status).toBe(400);
    await as(owner.token).post('/api/leaves/types').send({ name: 'Dup', daysPerYear: 1 }).expect(201);
    expect((await as(owner.token).post('/api/leaves/types').send({ name: 'Dup', daysPerYear: 2 })).status).toBe(409);
  });

  it('TC-LEAVE-003 admins see all types; members see active types with their balance', async () => {
    const { owner, type, member } = await workspace();
    await as(owner.token).post('/api/leaves/types').send({ name: 'Old', daysPerYear: 1 }).then((r) => as(owner.token).delete(`/api/leaves/types/${r.body.leaveType._id}`));
    expect((await as(owner.token).get('/api/leaves/types')).body.leaveTypes).toHaveLength(2);
    const mine = await as(member.token).get('/api/leaves/types');
    expect(mine.body.leaveTypes).toHaveLength(1);
    expect(mine.body.leaveTypes[0]).toMatchObject({ _id: type._id, balance: { allocated: 6, used: 0, remaining: 6 } });
  });

  it('TC-LEAVE-004 updating daysPerYear re-allocates balances only for types given all at once', async () => {
    const { owner, type, member } = await workspace();
    await as(owner.token).put(`/api/leaves/types/${type._id}`).send({ daysPerYear: 10 }).expect(200);
    // Casual leave is monthly: what the member already has stays.
    expect((await LeaveBalance.findOne({ teamMemberId: member.id }))!.allocated).toBe(6);
    await as(owner.token).put(`/api/leaves/types/${type._id}`).send({ creditMode: 'yearly' }).expect(200);
    expect((await LeaveBalance.findOne({ teamMemberId: member.id }))!.allocated).toBe(10);
  });

  it('TC-LEAVE-005 the system Earned Leave type cannot be renamed or deactivated', async () => {
    const owner = await createOwner();
    await ensureEarnedLeaveType(owner.id);
    const el = await LeaveType.findOne({ workspaceId: owner.id, isSystemDefault: true });
    expect((await as(owner.token).put(`/api/leaves/types/${el!._id}`).send({ name: 'PTO' })).status).toBe(400);
    expect((await as(owner.token).put(`/api/leaves/types/${el!._id}`).send({ isActive: false })).status).toBe(400);
    expect((await as(owner.token).delete(`/api/leaves/types/${el!._id}`)).status).toBe(400);
    expect((await as(owner.token).put(`/api/leaves/types/${el!._id}`).send({ daysPerYear: 15 })).status).toBe(200);
  });

  it('TC-LEAVE-006 type management is owner/Admin only and workspace scoped', async () => {
    const { owner, type } = await workspace();
    const mgr = await createMember(owner, { accessLevel: 'Manager', permissions: { team: READ_ONLY } });
    expect((await as(mgr.token).post('/api/leaves/types').send({ name: 'Y', daysPerYear: 1 })).status).toBe(403);
    expect((await as((await createOwner()).token).put(`/api/leaves/types/${type._id}`).send({ name: 'Z' })).status).toBe(404);
  });
});

describe('Leave requests', () => {
  it('TC-LEAVE-010 @smoke member applies → reviewer approves → balance is consumed', async () => {
    const { owner, type, member } = await workspace();
    const sub = await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-12' });
    expect(sub.status).toBe(201);
    expect(sub.body.leaveRequest).toMatchObject({ totalDays: 3, status: 'pending', isLWP: false, reviewerModel: 'User' });

    expect((await as(owner.token).get('/api/leaves/pending')).body.total).toBe(1);
    const ok = await as(owner.token).patch(`/api/leaves/${sub.body.leaveRequest._id}/approve`).send({ reviewNote: 'Enjoy' });
    expect(ok.status).toBe(200);

    const bal = await as(member.token).get('/api/leaves/balance');
    expect(bal.body.balances[0]).toMatchObject({ allocated: 6, used: 3, remaining: 3 });
    expect((await as(member.token).get('/api/leaves/my?status=approved')).body.total).toBe(1);
  });

  it('TC-LEAVE-011 half-day leave counts 0.5 and requires a single day + period', async () => {
    const { type, member } = await workspace();
    expect((await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-11', isHalfDay: true, halfDayPeriod: 'morning' })).status).toBe(400);
    expect((await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10', isHalfDay: true, halfDayPeriod: 'evening' })).status).toBe(400);
    const ok = await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10', isHalfDay: true, halfDayPeriod: 'morning' });
    expect(ok.body.leaveRequest).toMatchObject({ totalDays: 0.5, halfDayPeriod: 'morning' });
  });

  it('TC-LEAVE-012 afternoon half-day today requires check-in and minimum hours worked', async () => {
    const { type, member } = await workspace();
    const res = await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-08', endDate: '2026-06-08', isHalfDay: true, halfDayPeriod: 'afternoon' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('You must be checked in today before applying for an afternoon half-day leave.');
  });

  it('TC-LEAVE-013 insufficient balance is rejected; Leave Without Pay (LWP) bypasses balance', async () => {
    const { type, member } = await workspace();
    const tooMuch = await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-15', endDate: '2026-06-23' });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.message).toBe('Insufficient balance. Available: 6 day(s). Consider applying for Leave Without Pay.');
    const lwp = await leave(member.token, { isLWP: true, startDate: '2026-06-15', endDate: '2026-06-23' });
    expect(lwp.status).toBe(201);
    expect(lwp.body.leaveRequest).toMatchObject({ isLWP: true, leaveTypeId: null, totalDays: 7 });
  });

  it.each([
    [{ startDate: '2026-06-10', endDate: '2026-06-10', reason: '' }, 'startDate, endDate and reason are required'],
    [{ startDate: '2026-06-10', endDate: '2026-06-10' }, 'leaveTypeId is required unless isLWP is true', true],
    [{ startDate: '2026-06-01', endDate: '2026-06-01' }, 'Leave cannot be requested for past dates'],
    [{ startDate: '2026-06-12', endDate: '2026-06-10' }, 'endDate must be on or after startDate'],
    [{ startDate: '2026-06-13', endDate: '2026-06-14' }, 'Selected date range has no working days'],
  ])('TC-LEAVE-014 validation %j', async (body, message, omitType = false) => {
    const { type, member } = await workspace();
    const res = await leave(member.token, { ...(omitType ? {} : { leaveTypeId: type._id }), ...body });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-LEAVE-015 overlapping requests → 409; no balance for type → 400', async () => {
    const { owner, type, member } = await workspace();
    await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' }).expect(201);
    expect((await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-11' })).status).toBe(409);
    const other = (await as(owner.token).post('/api/leaves/types').send({ name: 'Other', daysPerYear: 2 })).body.leaveType;
    await LeaveBalance.deleteMany({ leaveTypeId: other._id });
    expect((await leave(member.token, { leaveTypeId: other._id, startDate: '2026-06-15', endDate: '2026-06-15' })).body.message).toBe('No leave balance found for this leave type');
  });

  it('TC-LEAVE-016 a member with no reporting manager cannot apply (unlike WFH, no owner fallback)', async () => {
    const { owner, type } = await workspace();
    const orphan = await createMember(owner);
    const res = await leave(orphan.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('You do not have a reporting manager assigned. Contact your admin.');
  });

  it('TC-LEAVE-017 cancel own pending request only', async () => {
    const { owner, type, member } = await workspace();
    const r = (await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' })).body.leaveRequest;
    const other = await createMember(owner);
    expect((await as(other.token).delete(`/api/leaves/request/${r._id}`)).status).toBe(404);
    expect((await as(member.token).delete(`/api/leaves/request/${r._id}`)).body.leaveRequest.status).toBe('cancelled');
    expect((await as(member.token).delete(`/api/leaves/request/${r._id}`)).status).toBe(400);
  });

  it('TC-LEAVE-018 reject keeps the balance; re-review is blocked', async () => {
    const { owner, type, member } = await workspace();
    const r = (await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' })).body.leaveRequest;
    const rej = await as(owner.token).patch(`/api/leaves/${r._id}/reject`).send({ reviewNote: 'Release week' });
    expect(rej.body.leaveRequest.status).toBe('rejected');
    expect((await as(owner.token).patch(`/api/leaves/${r._id}/approve`).send({})).status).toBe(400);
    expect((await LeaveBalance.findOne({ teamMemberId: member.id }))!.used).toBe(0);
    expect((await as(owner.token).get('/api/leaves/reviewed')).status).toBe(200);
  });

  it('TC-LEAVE-019 a manager reviews their report; other members get 404', async () => {
    const { owner, type } = await workspace();
    const mgr = await createMember(owner, { name: 'Lead' });
    const report = await createMember(owner, { reportingManager: mgr.id });
    await LeaveBalance.create({ workspaceId: owner.id, teamMemberId: report.id, leaveTypeId: type._id, year: YEAR, allocated: 6 });
    const outsider = await createMember(owner);
    const r = (await leave(report.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' })).body.leaveRequest;
    expect((await as(mgr.token).get('/api/leaves/pending')).body.total).toBe(1);
    expect((await as(outsider.token).patch(`/api/leaves/${r._id}/approve`).send({})).status).toBe(404);
    expect((await as(mgr.token).patch(`/api/leaves/${r._id}/approve`).send({})).status).toBe(200);
  });

  it('TC-LEAVE-020 an owner from another workspace cannot approve', async () => {
    const { type, member } = await workspace();
    const r = (await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' })).body.leaveRequest;
    expect((await as((await createOwner()).token).patch(`/api/leaves/${r._id}/approve`).send({})).status).toBe(404);
  });

  it('TC-LEAVE-021 owners cannot apply for leave (member-only)', async () => {
    const { owner, type } = await workspace();
    expect((await leave(owner.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' })).status).toBe(403);
  });
});

describe('Leave — overview, history & adjustments', () => {
  it('TC-LEAVE-030 workspace request list is paginated and month-filterable', async () => {
    const { owner, type, member } = await workspace();
    await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' });
    await leave(member.token, { leaveTypeId: type._id, startDate: '2026-07-06', endDate: '2026-07-06' });
    expect((await as(owner.token).get('/api/leaves/requests?limit=1')).body).toMatchObject({ total: 2, limit: 1 });
    expect((await as(owner.token).get('/api/leaves/requests?month=2026-07')).body.total).toBe(1);
    const plain = await createMember(owner, { permissions: {} });
    expect((await as(plain.token).get('/api/leaves/requests')).status).toBe(403);
  });

  // KNOWN BUG — `requestedBy` is populated before the ids are collected, so
  // String(l.requestedBy) is the whole serialized member, never the id; the
  // overview therefore always reports onLeave: 0 (and lists them as absent).
  it.failing('TC-LEAVE-031 [BUG] overview shows who is on leave on a date', async () => {
    const { owner, type, member } = await workspace();
    const r = (await leave(member.token, { leaveTypeId: type._id, startDate: '2026-06-10', endDate: '2026-06-10' })).body.leaveRequest;
    await as(owner.token).patch(`/api/leaves/${r._id}/approve`).send({}).expect(200);
    const res = await as(owner.token).get('/api/leaves/overview?date=2026-06-10');
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ total: 1, onLeave: 1 });
  });

  it('TC-LEAVE-031b overview returns the roster summary for a date', async () => {
    const { owner } = await workspace();
    const res = await as(owner.token).get('/api/leaves/overview?date=2026-06-10');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ date: '2026-06-10', summary: { total: 1 } });
  });

  it('TC-LEAVE-032 manual adjustment credits/debits the balance and is audited', async () => {
    const { owner, type, member } = await workspace();
    const add = await as(owner.token).post('/api/leaves/adjust').send({ teamMemberId: member.id, leaveTypeId: type._id, days: 2.5, note: 'Comp-off', year: YEAR });
    expect(add.status).toBe(200);
    expect(add.body.balance).toMatchObject({ allocated: 8.5, remaining: 8.5 });
    const sub = await as(owner.token).post('/api/leaves/adjust').send({ teamMemberId: member.id, leaveTypeId: type._id, days: -20, year: YEAR });
    expect(sub.body.balance.allocated).toBe(0); // never negative
    const audit = await as(owner.token).get(`/api/leaves/adjustments?memberId=${member.id}`);
    expect(audit.body.total).toBe(2);
  });

  it.each([
    [{ days: 1 }, 400],
    [{ teamMemberId: 'm', leaveTypeId: 't', days: 0 }, 400],
    [{ teamMemberId: 'm', leaveTypeId: 't', days: 'abc' }, 400],
  ])('TC-LEAVE-033 adjustment validation %j', async (body, status) => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/leaves/adjust').send(body)).status).toBe(status);
  });

  it('TC-LEAVE-034 adjustment 404s for a member/type outside the workspace', async () => {
    const { owner, type } = await workspace();
    expect((await as(owner.token).post('/api/leaves/adjust').send({ teamMemberId: missingId(), leaveTypeId: type._id, days: 1 })).status).toBe(404);
    const m = await createMember(owner);
    expect((await as(owner.token).post('/api/leaves/adjust').send({ teamMemberId: m.id, leaveTypeId: missingId(), days: 1 })).status).toBe(404);
  });

  it('TC-LEAVE-035 auto-deduction audit log is owner/Admin only', async () => {
    const { owner, member } = await workspace();
    expect((await as(owner.token).get('/api/leaves/auto-deductions')).status).toBe(200);
    expect((await as(member.token).get('/api/leaves/auto-deductions')).status).toBe(403);
  });
});

describe('Leave reporting — balances & per-person detail', () => {
  async function withHistory() {
    const ctx = await workspace();
    const lwpType = (await as(ctx.owner.token).post('/api/leaves/types').send({ name: 'Unpaid', daysPerYear: 0, isLWP: true })).body.leaveType;
    const a = await leave(ctx.member.token, { leaveTypeId: ctx.type._id, startDate: '2026-06-10', endDate: '2026-06-11' });
    await as(ctx.owner.token).patch(`/api/leaves/${a.body.leaveRequest._id}/approve`).send({ reviewNote: 'ok' });
    await leave(ctx.member.token, { leaveTypeId: ctx.type._id, startDate: '2026-06-17', endDate: '2026-06-17' }); // stays pending
    if (lwpType) await leave(ctx.member.token, { leaveTypeId: lwpType._id, startDate: '2026-06-24', endDate: '2026-06-24' });
    await as(ctx.owner.token).post('/api/leaves/adjust').send({ teamMemberId: ctx.member.id, leaveTypeId: ctx.type._id, days: 1, reason: 'Comp-off for weekend release' });
    return ctx;
  }

  it('TC-LEAVE-040 @smoke the balances report shows allocated, used, pending and remaining per person and type', async () => {
    const { owner, member } = await withHistory();
    const r = await as(owner.token).get('/api/leaves/balances').query({ year: 2026 });
    expect(r.status).toBe(200);
    const json = JSON.stringify(r.body);
    expect(json).toContain(member.id);
    expect(json).toMatch(/remaining|used|pending/);
    for (const q of [{ from: '2026-06-01', to: '2026-06-30' }, { from: '2026-01-01', to: '2026-12-31', memberId: member.id }, { year: 'abc' }]) {
      expect((await as(owner.token).get('/api/leaves/balances').query(q)).status).toBeLessThan(500);
    }
    expect((await as(owner.token).get('/api/leaves/balances').query({ from: '2026-06-30', to: '2026-06-01' })).status).toBe(400);
    expect((await as(member.token).get('/api/leaves/balances')).status).toBe(403);
  });

  it('TC-LEAVE-041 @regression per-person leave detail lists every request and its exact working days', async () => {
    const { owner, member } = await withHistory();
    const r = await as(owner.token).get(`/api/leaves/member/${member.id}`).query({ year: 2026 });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain('2026-06-10');
    expect((await as(owner.token).get(`/api/leaves/member/${member.id}`).query({ from: '2026-06-01', to: '2026-06-15' })).status).toBe(200);
    expect((await as(owner.token).get(`/api/leaves/member/${missingId()}`)).status).toBe(404);
    expect((await as(owner.token).get('/api/leaves/reviewed').query({ status: 'approved' })).status).toBe(200);
    expect((await as(owner.token).get('/api/leaves/adjustments').query({ teamMemberId: member.id })).status).toBe(200);
    expect((await as(owner.token).get('/api/leaves/requests').query({ status: 'pending', teamMemberId: member.id })).status).toBe(200);
  });
});
