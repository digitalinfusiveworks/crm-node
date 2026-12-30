/**
 * Payroll operations: pre-flight, exclusions, delete, calendar mirroring, acknowledgements, cancel/reopen,
 * payment tracking, bank-file safety, publish notifications, pagination, tax-slab refresh.
 */
import mongoose from 'mongoose';
import { as, expectStatus } from '../helpers/api';
import { createMember } from '../helpers/factories';
import {
  PERIOD, WEEKDAYS, setupWorkspace, assignSalary, attend, newRun, calculate, rows, finish, Ctx,
} from '../helpers/payrollPeriod';
import TeamMember from '../../src/models/TeamMember';
import PayrollPeriod from '../../src/models/PayrollPeriod';
import PayrollRun from '../../src/models/PayrollRun';
import PayrollAdjustment from '../../src/models/PayrollAdjustment';
import Notification from '../../src/models/Notification';
import TaxSlab from '../../src/models/TaxSlab';

const W = WEEKDAYS();
const check = (body: any, code: string) => body.checks.find((c: any) => c.code === code);

/** An extra employee on payroll, optionally without a salary / bank. */
async function addEmployee(ctx: Ctx, name: string, o: { salary?: boolean; bank?: boolean } = {}) {
  const m = await createMember(ctx.owner, { name });
  await TeamMember.updateOne({ _id: m.id }, { isEmployee: true, employeeSince: new Date('2025-01-01'), joiningDate: new Date('2025-01-01') });
  if (o.salary !== false) await assignSalary(ctx, m.id, o.bank === false ? { bankAccountNumber: undefined, bankIfsc: undefined, bankAccountName: undefined } : {});
  return m;
}

describe('Pre-flight and exclusions', () => {
  it('TC-PAY-200 pre-flight lists who is in the run and blocks on people with no salary; excluding them clears the block', async () => {
    const ctx = await setupWorkspace();
    const nosal = await addEmployee(ctx, 'No Salary Nina', { salary: false });
    const nobank = await addEmployee(ctx, 'No Bank Bob', { bank: false });
    const id = await newRun(ctx);

    let pre = (await ctx.a.get(`/api/payroll/runs/${id}/preflight`)).body;
    expect(pre.ready).toBe(false);
    expect(pre.summary).toMatchObject({ eligible: 3, missingSalary: 1, missingBank: 1 });
    expect(check(pre, 'MISSING_SALARY')).toMatchObject({ severity: 'blocking' });
    expect(check(pre, 'MISSING_SALARY').message).toContain('No Salary Nina');
    expect(check(pre, 'MISSING_BANK')).toMatchObject({ severity: 'warning' });
    expect(check(pre, 'TAX_SLABS_MISSING')).toMatchObject({ severity: 'warning' });
    expect(pre.employees.find((e: any) => e.name === 'No Bank Bob')).toMatchObject({ hasSalary: true, hasBank: false });

    // Without exclusion, the run can be calculated but not submitted (blocking exception).
    expectStatus(await ctx.a.put(`/api/payroll/runs/${id}/exclusions`).send({ exclusions: [{ employeeId: nosal.id, reason: 'Contractor - paid separately' }] }), 200);
    pre = (await ctx.a.get(`/api/payroll/runs/${id}/preflight`)).body;
    expect(pre.ready).toBe(true);
    expect(pre.summary).toMatchObject({ eligible: 2, excluded: 1, missingSalary: 0 });
    expect(pre.excluded[0]).toMatchObject({ name: 'No Salary Nina', exclusionReason: 'Contractor - paid separately' });

    await calculate(ctx, id);
    const rs = await rows(ctx, id);
    expect(rs.map((r) => r.employeeName).sort()).toEqual(['Employee 1', 'No Bank Bob']);
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/submit-review`).send({}), 200); // no blocking exceptions left
    void nobank;
  });

  it('TC-PAY-201 changing exclusions after Calculate marks the run stale until it is recalculated; bad input is refused', async () => {
    const ctx = await setupWorkspace({ employees: 2 });
    const id = await newRun(ctx); await calculate(ctx, id);
    expectStatus(await ctx.a.put(`/api/payroll/runs/${id}/exclusions`).send({ employeeIds: [ctx.emps[1].id], reason: 'on hold' }), 200);
    expect((await ctx.a.get(`/api/payroll/runs/${id}`)).body.run.inputsChangedAfterCalculation).toBe(true);
    expect((await ctx.a.post(`/api/payroll/runs/${id}/submit-review`).send({})).status).toBe(409);
    await calculate(ctx, id);
    expect(await rows(ctx, id)).toHaveLength(1);
    expect((await ctx.a.put(`/api/payroll/runs/${id}/exclusions`).send({ employeeIds: [new mongoose.Types.ObjectId().toString()] })).status).toBe(404);
    expect((await ctx.a.put(`/api/payroll/runs/${id}/exclusions`).send({})).status).toBe(400);
    expect((await as(ctx.emps[0].token).put(`/api/payroll/runs/${id}/exclusions`).send({ employeeIds: [] })).status).toBe(403);
    // Clearing the list brings everyone back.
    expectStatus(await ctx.a.put(`/api/payroll/runs/${id}/exclusions`).send({ employeeIds: [] }), 200);
    await calculate(ctx, id);
    expect(await rows(ctx, id)).toHaveLength(2);
  });

  it('TC-PAY-202 [mid-year] pre-flight tells you when TDS slabs are outdated (no 87A rebate) and a refresh fixes it, keeping verified slabs', async () => {
    const ctx = await setupWorkspace();
    const fy = '2026-2027';
    expectStatus(await ctx.t.post('/api/payroll/statutory/rules/seed').send({ financialYear: fy }), 200);
    const slabs = (await ctx.t.get('/api/payroll/statutory/tax-slabs').query({ financialYear: fy })).body.slabs;
    const newSlab = slabs.find((s: any) => s.regime === 'new'); const oldSlab = slabs.find((s: any) => s.regime === 'old');
    // Simulate a workspace that seeded the OLD defaults: no rebate on the new regime, and the old regime verified by a human.
    expectStatus(await ctx.t.patch(`/api/payroll/statutory/tax-slabs/${newSlab._id}`).send({ rebateThreshold: 0, rebateMax: 0 }), 200);
    expectStatus(await ctx.t.patch(`/api/payroll/statutory/tax-slabs/${oldSlab._id}`).send({ isVerified: true, standardDeduction: 55555 }), 200);
    const id = await newRun(ctx, '2026-05');
    expect(check((await ctx.a.get(`/api/payroll/runs/${id}/preflight`)).body, 'TAX_SLAB_NO_REBATE')).toBeTruthy();

    const refresh = await ctx.t.post('/api/payroll/statutory/rules/seed').send({ financialYear: fy, refresh: true });
    expect(refresh.body).toMatchObject({ taxSlabsRetired: 1, taxSlabsSeeded: 1 });
    const after = (await ctx.t.get('/api/payroll/statutory/tax-slabs').query({ financialYear: fy })).body.slabs;
    expect(after.find((s: any) => s.regime === 'new')).toMatchObject({ rebateThreshold: 1200000, rebateMax: 60000, marginalRelief: true });
    expect(after.find((s: any) => s.regime === 'old')).toMatchObject({ isVerified: true, standardDeduction: 55555 }); // untouched
    expect(check((await ctx.a.get(`/api/payroll/runs/${id}/preflight`)).body, 'TAX_SLAB_NO_REBATE')).toBeUndefined();
  });
});

describe('Delete, calendar and period validation', () => {
  it('TC-PAY-210 a Draft/Calculated run can be deleted (freeing its period and idempotency key); a locked one cannot', async () => {
    const ctx = await setupWorkspace();
    await attend(ctx, ctx.emps[0].id, W);
    const key = 'abc-123';
    const id = await newRun(ctx, PERIOD, { idempotencyKey: key });
    await calculate(ctx, id);
    expect((await as(ctx.emps[0].token).delete(`/api/payroll/runs/${id}`)).status).toBe(403);
    expectStatus(await ctx.a.delete(`/api/payroll/runs/${id}`), 200);
    expect((await ctx.a.get(`/api/payroll/runs/${id}`)).status).toBe(404);
    expect(await rows(ctx, id)).toHaveLength(0);

    const again = await ctx.a.post('/api/payroll/runs').send({ period: PERIOD, idempotencyKey: key });
    expectStatus(again, 201);                       // a NEW run, not the deleted one handed back
    expect(again.body.run._id).not.toBe(id);
    await calculate(ctx, again.body.run._id); await finish(ctx, again.body.run._id);
    const del = await ctx.a.delete(`/api/payroll/runs/${again.body.run._id}`);
    expect(del.status).toBe(409);
    expect(del.body.message).toMatch(/LOCKED/);
  });

  it('TC-PAY-211 the payroll calendar entry is linked automatically and mirrors the run through its whole life', async () => {
    const ctx = await setupWorkspace();
    await attend(ctx, ctx.emps[0].id, W);
    const cal = await ctx.t.post('/api/payroll/calendars').send({ period: PERIOD, label: 'May 2026', processingStart: '2026-05-01', processingEnd: '2026-05-31', inputCutOffDate: '2026-05-25', payDate: '2026-05-31' });
    expectStatus(cal, 201);
    const calId = cal.body.period._id;
    const status = async () => (await PayrollPeriod.findById(calId).lean())!.status;

    const id = await newRun(ctx);
    expect(String((await ctx.a.get(`/api/payroll/runs/${id}`)).body.run.payrollPeriodId)).toBe(calId); // auto-linked
    expect(await status()).toBe('draft');
    await calculate(ctx, id);                                   expect(await status()).toBe('calculated');
    await ctx.a.post(`/api/payroll/runs/${id}/submit-review`);  expect(await status()).toBe('under_review');
    await ctx.t.post(`/api/payroll/runs/${id}/approve`);        expect(await status()).toBe('approved');
    await ctx.t.post(`/api/payroll/runs/${id}/lock`);           expect(await status()).toBe('locked');
    await ctx.t.post(`/api/payroll/runs/${id}/publish`);        expect(await status()).toBe('published');
  });

  it('TC-PAY-212 an explicit calendar entry / group must exist and match the run; bad periods are rejected', async () => {
    const ctx = await setupWorkspace();
    const cal = (await ctx.t.post('/api/payroll/calendars').send({ period: '2026-06', label: 'June', processingStart: '2026-06-01', processingEnd: '2026-06-30', inputCutOffDate: '2026-06-25', payDate: '2026-06-30' })).body.period;
    const bad = (b: any) => ctx.a.post('/api/payroll/runs').send(b);
    expect((await bad({ period: PERIOD, payrollPeriodId: cal._id })).status).toBe(400);                         // June entry on a May run
    expect((await bad({ period: '2026-06', payrollPeriodId: new mongoose.Types.ObjectId().toString() })).status).toBe(404);
    expect((await bad({ period: '2026-06', payrollGroupId: new mongoose.Types.ObjectId().toString() })).status).toBe(404);
    expect((await bad({ period: '2026-13' })).status).toBe(400);
    expect((await bad({ period: '2026-5' })).status).toBe(400);
    expectStatus(await bad({ period: '2026-06', payrollPeriodId: cal._id }), 201);
  });

  it('TC-PAY-213 variance compares against the last run that actually went out BEFORE this period', async () => {
    const ctx = await setupWorkspace();
    await attend(ctx, ctx.emps[0].id, W);
    const may = await newRun(ctx, '2026-05'); await calculate(ctx, may); await finish(ctx, may);
    const june = await newRun(ctx, '2026-06');
    const april = await newRun(ctx, '2026-04'); // created AFTER june: must still compare against nothing, not june
    expect(String((await ctx.a.get(`/api/payroll/runs/${june}`)).body.run.previousRunId)).toBe(may);
    expect((await ctx.a.get(`/api/payroll/runs/${april}`)).body.run.previousRunId).toBeNull();
  });
});

describe('Warnings, adjustments and reopening', () => {
  it('TC-PAY-220 a warning can be acknowledged with a note and the acknowledgement survives Recalculate; blocking exceptions cannot be waved through', async () => {
    const ctx = await setupWorkspace();
    await addEmployee(ctx, 'No Salary Sam', { salary: false });
    const id = await newRun(ctx); await calculate(ctx, id);                       // nobody attended -> MISSING_ATTENDANCE warning
    const rs = await rows(ctx, id);
    const warned = rs.find((r) => r.employeeName === 'Employee 1');
    const blocked = rs.find((r) => r.employeeName === 'No Salary Sam');
    expect(warned.exceptions.find((e: any) => e.code === 'MISSING_ATTENDANCE')).toBeTruthy();

    const ack = (rowId: string, code: string, body: any) => ctx.a.patch(`/api/payroll/runs/${id}/employees/${rowId}/exceptions/${code}/acknowledge`).send(body);
    expect((await ack(warned._id, 'MISSING_ATTENDANCE', {})).status).toBe(400);                                    // a note is required
    expect((await ack(warned._id, 'NOT_A_CODE', { note: 'x' })).status).toBe(404);
    const blockedTry = await ack(blocked._id, 'MISSING_SALARY_STRUCTURE', { note: 'ignore' });
    expect(blockedTry.status).toBe(422);
    expect(blockedTry.body.message).toMatch(/exclude/i);
    expectStatus(await ack(warned._id, 'MISSING_ATTENDANCE', { note: 'On approved site visit all month' }), 200);

    expect((await ctx.a.post(`/api/payroll/runs/${id}/validate`).send({})).body.unresolvedWarningCount).toBe(0);
    const listed = (await ctx.a.get(`/api/payroll/runs/${id}/exceptions`)).body.exceptions.find((e: any) => e.code === 'MISSING_ATTENDANCE');
    expect(listed).toMatchObject({ resolutionNote: 'On approved site visit all month' });
    expect(listed.resolvedAt).toBeTruthy();

    await calculate(ctx, id);                                                                                         // recalculating keeps it acknowledged
    const again = (await rows(ctx, id)).find((r) => r.employeeName === 'Employee 1');
    expect(again.exceptions.find((e: any) => e.code === 'MISSING_ATTENDANCE').resolvedAt).toBeTruthy();
  });

  it('TC-PAY-221 a pending adjustment can be cancelled (once); a run that already counted it must be recalculated', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    const first = await newRun(ctx); await calculate(ctx, first); await finish(ctx, first);
    const adj = (await ctx.a.post(`/api/payroll/runs/${first}/adjustments`).send({ employeeId: e, type: 'arrear', amount: 900, reason: 'typo' })).body.adjustment;

    const off = (await ctx.a.post('/api/payroll/runs/off-cycle').send({ period: PERIOD, employeeIds: [e] })).body.run._id;
    await calculate(ctx, off);                                                          // folds the adjustment in
    expect((await as(ctx.emps[0].token).post(`/api/payroll/runs/${first}/adjustments/${adj._id}/cancel`).send({})).status).toBe(403);
    expectStatus(await ctx.a.post(`/api/payroll/runs/${first}/adjustments/${adj._id}/cancel`).send({}), 200);
    expect((await PayrollAdjustment.findById(adj._id).lean())!.status).toBe('cancelled');
    expect((await ctx.a.post(`/api/payroll/runs/${first}/adjustments/${adj._id}/cancel`).send({})).status).toBe(409);
    expect((await ctx.a.get(`/api/payroll/runs/${off}`)).body.run.inputsChangedAfterCalculation).toBe(true);
    expect((await ctx.a.post(`/api/payroll/runs/${off}/submit-review`).send({})).status).toBe(409);
    await calculate(ctx, off);
    expect((await rows(ctx, off))[0].earnings.find((x: any) => x.code === 'ADJUSTMENT')).toBeUndefined();
  });

  it('TC-PAY-222 an APPROVED run can be reopened (reason required) to change inputs and recalculate', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    const id = await newRun(ctx); await calculate(ctx, id);
    await finish(ctx, id, { lock: false });
    expect((await ctx.a.post(`/api/payroll/runs/${id}/reopen`).send({})).status).toBe(400);
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/reopen`).send({ reason: 'Forgot the diwali bonus' }), 200);
    const run = (await ctx.a.get(`/api/payroll/runs/${id}`)).body.run;
    expect(run.status).toBe('CALCULATED');
    expect(run.approvals[run.approvals.length - 1]).toMatchObject({ action: 'REOPENED', comments: 'Forgot the diwali bonus' });
    expectStatus(await ctx.a.put(`/api/payroll/runs/${id}/inputs`).send({ inputs: [{ employeeId: e, bonusAmount: 4000 }] }), 200);
    await calculate(ctx, id);
    expect((await rows(ctx, id))[0].grossEarnings).toBe(46000);
    expect((await ctx.t.post(`/api/payroll/runs/${id}/reopen`).send({ reason: 'x' })).status).toBe(409); // only APPROVED can be reopened
  });
});

describe('Payment tracking and bank files', () => {
  async function lockedRun(ctx: Ctx, attendees: number) {
    for (let i = 0; i < attendees; i++) await attend(ctx, ctx.emps[i].id, W);
    const id = await newRun(ctx); await calculate(ctx, id); await finish(ctx, id);
    return id;
  }
  const bankBatches = async (ctx: Ctx, id: string, wantAtLeast = 1) => {
    for (let i = 0; i < 80; i++) {
      const p = (await ctx.t.get('/api/payroll/exports/bank').query({ payrollRunId: id })).body.payments as any[];
      if (p.length >= wantAtLeast) return p;
      await new Promise((r) => setTimeout(r, 50));
    }
    return [] as any[];
  };

  it('TC-PAY-230 "mark as paid" records payment on a locked run (only locked/published runs)', async () => {
    const ctx = await setupWorkspace();
    await attend(ctx, ctx.emps[0].id, W);
    const id = await newRun(ctx); await calculate(ctx, id);
    expect((await ctx.t.post(`/api/payroll/runs/${id}/mark-paid`).send({})).status).toBe(409);
    await finish(ctx, id);
    expect((await ctx.t.get(`/api/payroll/runs/${id}`)).body.run.paymentStatus).toBe('UNPAID');
    expect((await ctx.t.post(`/api/payroll/runs/${id}/mark-paid`).send({ paidOn: 'not-a-date' })).status).toBe(400);
    expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/mark-paid`).send({ paidOn: '2026-05-31', reference: 'NEFT-BATCH-77' }), 200);
    const run = (await ctx.t.get(`/api/payroll/runs/${id}`)).body.run;
    expect(run).toMatchObject({ paymentStatus: 'PAID', paymentReference: 'NEFT-BATCH-77' });
    // Once salaries are paid the run can't be unlocked.
    expect((await ctx.t.post(`/api/payroll/runs/${id}/unlock`).send({ reason: 'oops' })).status).toBe(409);
  });

  it('TC-PAY-231 bank file: zero-net people are left out; one file per run (replace is explicit); reconciliation rolls up to the run', async () => {
    const ctx = await setupWorkspace({ employees: 3 });
    const id = await lockedRun(ctx, 2);                                          // the third employee has no attendance -> net 0
    expectStatus(await ctx.t.post('/api/payroll/exports/bank').send({ payrollRunId: id }), 202);
    const [batch] = await bankBatches(ctx, id);
    expect(batch.employeeCount).toBe(2);                                          // the zero-net employee is not in the file
    expect(batch.totalAmount).toBe(80400);

    const dup = await ctx.t.post('/api/payroll/exports/bank').send({ payrollRunId: id });
    expect(dup.status).toBe(409);
    expect(dup.body.canReplace).toBe(true);
    expectStatus(await ctx.t.post('/api/payroll/exports/bank').send({ payrollRunId: id, replace: true }), 202);
    await new Promise((r) => setTimeout(r, 400));
    const batches = await bankBatches(ctx, id);
    expect(batches).toHaveLength(1);                                              // replaced, not duplicated

    const [e1, e2] = ctx.emps;
    expectStatus(await ctx.t.patch(`/api/payroll/exports/bank/${batches[0]._id}/lines/${e1.id}`).send({ status: 'paid', note: 'UTR1' }), 200);
    expect((await ctx.t.get(`/api/payroll/runs/${id}`)).body.run.paymentStatus).toBe('PARTIALLY_PAID');
    const last = await ctx.t.patch(`/api/payroll/exports/bank/${batches[0]._id}/lines/${e2.id}`).send({ status: 'paid', note: 'UTR2' });
    expect(last.body.runPaymentStatus).toBe('PAID');
    expect((await ctx.t.get(`/api/payroll/runs/${id}`)).body.run.paymentStatus).toBe('PAID');

    const regen = await ctx.t.post('/api/payroll/exports/bank').send({ payrollRunId: id, replace: true });
    expect(regen.status).toBe(409);                                               // reconciled: can never be regenerated
    expect(regen.body.canReplace).toBeUndefined();
    expect((await ctx.t.post(`/api/payroll/runs/${id}/unlock`).send({ reason: 'x' })).status).toBe(409);
  });

  it('TC-PAY-232 CSV downloads neutralise spreadsheet formulas in names (=, +, -, @) but leave numbers alone', async () => {
    const ctx = await setupWorkspace();
    await TeamMember.updateOne({ _id: ctx.emps[0].id }, { name: '=HYPERLINK("http://evil","x")' });
    const id = await lockedRun(ctx, 1);
    await ctx.t.post('/api/payroll/exports/bank').send({ payrollRunId: id });
    const [batch] = await bankBatches(ctx, id);
    const csv = (await ctx.t.get(`/api/payroll/exports/bank/${batch._id}/download`)).text;
    expect(csv).toContain(`'=HYPERLINK`);
    expect(csv).not.toMatch(/(^|,)"?=HYPERLINK/m);
    expect(csv).toContain('40200');
  });

  it('TC-PAY-233 publishing a run tells each employee their payslip is ready', async () => {
    const ctx = await setupWorkspace({ employees: 2 });
    await lockedRun(ctx, 2).then((id) => ctx.t.post(`/api/payroll/runs/${id}/publish`).send({}).expect(200));
    const n: any = await Notification.findOne({ title: 'Payslip available' }).lean();
    expect(n).toBeTruthy();
    const recipients = (n.recipientIds || []).map(String);
    expect(recipients).toEqual(expect.arrayContaining([ctx.emps[0].id, ctx.emps[1].id]));
    expect(n.link).toBe('/dashboard/payslips/my');
  });
});

describe('Review screen data and salary set-up', () => {
  it('TC-PAY-240 the employee list paginates, searches and filters to rows with warnings', async () => {
    const ctx = await setupWorkspace({ employees: 3 });
    await attend(ctx, ctx.emps[0].id, W); await attend(ctx, ctx.emps[1].id, W);       // the third has no attendance -> a warning
    const id = await newRun(ctx); await calculate(ctx, id);
    const page2 = (await ctx.a.get(`/api/payroll/runs/${id}/employees`).query({ page: 2, pageSize: 2 })).body;
    expect(page2).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    expect(page2.employees).toHaveLength(1);
    expect((await ctx.a.get(`/api/payroll/runs/${id}/employees`).query({ q: 'Employee 2' })).body.total).toBe(1);
    expect((await ctx.a.get(`/api/payroll/runs/${id}/employees`).query({ q: '(' })).status).toBe(200); // regex characters are escaped, not an error
    const warned = (await ctx.a.get(`/api/payroll/runs/${id}/employees`).query({ withExceptions: 'true' })).body;
    expect(warned.total).toBe(1);
    expect(warned.employees[0].employeeName).toBe('Employee 3');
    expect(warned.employees[0].earnings.length).toBeGreaterThan(0);                  // full line items are there for a drill-down
  });

  it('TC-PAY-241 assigning a salary whose components do not add up to CTC returns a clear warning', async () => {
    const ctx = await setupWorkspace({ employees: 1 });
    const m = await addEmployee(ctx, 'Warn Wendy', { salary: false });
    const res = await ctx.t.post(`/api/employees/${m.id}/salary`).send({ salaryStructureId: ctx.structure._id, annualCTC: 1_200_000, effectiveFrom: '2025-01-01' });
    expectStatus(res, 201);
    expect(res.body.warnings).toHaveLength(1);
    expect(res.body.warnings[0]).toMatch(/balancing/i);
    expect(res.body.warnings[0]).toMatch(/42,000/);
  });

  it('TC-PAY-242 a balancing component must be an earning', async () => {
    const ctx = await setupWorkspace({ employees: 1 });
    const bad = await ctx.t.post('/api/salary-components').send({ name: 'Bad', code: 'BAD', category: 'deduction', calculationMethod: 'balancing' });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toMatch(/earning/i);
  });

  it('TC-PAY-243 Full & Final creation validates its fields (a wrong field name used to pass a < 500 check unnoticed)', async () => {
    const ctx = await setupWorkspace();
    const bad = await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: ctx.emps[0].id, period: PERIOD, lastWorkingDay: '2026-05-15' }); // wrong field name
    expect(bad.status).toBe(400);
    expect(bad.body.message).toMatch(/lastWorkingDate/);
    expect((await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: ctx.emps[0].id, period: PERIOD, lastWorkingDate: 'tomorrow-ish' })).status).toBe(400);
    const ok = await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: ctx.emps[0].id, period: PERIOD, lastWorkingDate: '2026-05-15' });
    expectStatus(ok, 201);
    expect((await PayrollRun.findById(ok.body.run._id).lean())!.settlement!.lastWorkingDate).toBeTruthy();
  });
});
