/**
 * A payroll group is how you pay only some people in a run (no need to exclude everyone else one by one).
 */
import { expectStatus } from '../helpers/api';
import { WEEKDAYS, setupWorkspace, attend, newRun, calculate, rows } from '../helpers/payrollPeriod';

const W = WEEKDAYS();
const check = (body: any, code: string) => body.checks.find((c: any) => c.code === code);

describe('Payroll group runs', () => {
  it('TC-PAY-320 a run for a group pays ONLY its members; the same month can still have a whole-workspace run', async () => {
    const ctx = await setupWorkspace({ employees: 3 });
    const [e1, e2, e3] = ctx.emps;
    for (const e of ctx.emps) await attend(ctx, e.id, W);

    const g = await ctx.t.post('/api/payroll/groups').send({ name: 'Test payroll', memberIds: [e1.id, e2.id] });
    expectStatus(g, 201);
    expect(g.body.group.memberIds).toHaveLength(2);

    const grouped = await newRun(ctx, '2026-05', { payrollGroupId: g.body.group._id });
    const pre = (await ctx.a.get(`/api/payroll/runs/${grouped}/preflight`)).body;
    expect(pre.summary.eligible).toBe(2);
    expect(pre.employees.map((e: any) => e.name).sort()).toEqual(['Employee 1', 'Employee 2']);
    await calculate(ctx, grouped);
    expect((await rows(ctx, grouped)).map((r) => String(r.employeeId)).sort()).toEqual([e1.id, e2.id].sort());

    const everyone = await newRun(ctx, '2026-05');                                    // no group: the whole workspace
    await calculate(ctx, everyone);
    expect(await rows(ctx, everyone)).toHaveLength(3);
    void e3;
  });

  it('TC-PAY-321 members can be changed after the group exists, and the next run follows the new list', async () => {
    const ctx = await setupWorkspace({ employees: 3 });
    const [e1, e2, e3] = ctx.emps;
    for (const e of ctx.emps) await attend(ctx, e.id, W);
    const gid = (await ctx.t.post('/api/payroll/groups').send({ name: 'G', memberIds: [e1.id] })).body.group._id;

    const upd = await ctx.t.put(`/api/payroll/groups/${gid}`).send({ memberIds: [e2.id, e3.id] });
    expectStatus(upd, 200);
    expect(upd.body.group.memberIds.map(String).sort()).toEqual([e2.id, e3.id].sort());

    const id = await newRun(ctx, '2026-05', { payrollGroupId: gid });
    await calculate(ctx, id);
    expect((await rows(ctx, id)).map((r) => String(r.employeeId)).sort()).toEqual([e2.id, e3.id].sort());
  });

  it('TC-PAY-322 a group with no members is flagged by pre-flight and cannot be calculated (nobody to pay)', async () => {
    const ctx = await setupWorkspace({ employees: 2 });
    const gid = (await ctx.t.post('/api/payroll/groups').send({ name: 'Empty group' })).body.group._id;
    const id = await newRun(ctx, '2026-05', { payrollGroupId: gid });
    const pre = (await ctx.a.get(`/api/payroll/runs/${id}/preflight`)).body;
    expect(pre.ready).toBe(false);
    expect(check(pre, 'NO_ELIGIBLE_EMPLOYEES')).toMatchObject({ severity: 'blocking' });
    expect((await ctx.a.post(`/api/payroll/runs/${id}/calculate`).send({})).status).toBe(422);
  });

  it('TC-PAY-323 people who are not in this workspace are ignored when saving members', async () => {
    const ctx = await setupWorkspace({ employees: 1 });
    const other = await setupWorkspace({ employees: 1 });
    const g = await ctx.t.post('/api/payroll/groups').send({ name: 'Mixed', memberIds: [ctx.emps[0].id, other.emps[0].id] });
    expectStatus(g, 201);
    expect(g.body.group.memberIds.map(String)).toEqual([ctx.emps[0].id]);
  });
});
