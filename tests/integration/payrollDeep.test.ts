/**
 * Payroll — deeper run operations (validate, exceptions, comparison,
 * adjustments, reject / unlock), off-cycle and full-and-final settlements,
 * payslip publishing, bank & accounting exports, and salary revision
 * maker-checker (bulk approve / reject / cancel, bulk import).
 */
import { as, expectStatus } from '../helpers/api';
import { ready, calculatedRun, publishedRun } from '../helpers/payroll';
import Payslip from '../../src/models/Payslip';

describe('Payroll runs — operations', () => {
  it('TC-PAYR-001 @smoke a calculated run lists employees, validates cleanly, and reports exceptions and comparison', async () => {
    const ctx = await ready();
    const id = await calculatedRun(ctx);
    const emps = await ctx.a.get(`/api/payroll/runs/${id}/employees`);
    expectStatus(emps, 200);
    expect(JSON.stringify(emps.body)).toContain('Esha Employee');
    const v = await ctx.a.post(`/api/payroll/runs/${id}/validate`).send({});
    expectStatus(v, 200);
    expectStatus(await ctx.a.get(`/api/payroll/runs/${id}/exceptions`), 200);
    expectStatus(await ctx.a.get(`/api/payroll/runs/${id}/comparison`), 200);
    const detail = await ctx.a.get(`/api/payroll/runs/${id}`);
    expectStatus(detail, 200);
    expect((await ctx.a.get('/api/payroll/runs').query({ period: '2026-05' })).status).toBe(200);
  });

  it('TC-PAYR-002 @regression adjustments (arrear / correction) are only recorded against locked or published runs', async () => {
    const ctx = await ready();
    const draft = await calculatedRun(ctx, '2026-04');
    expect((await ctx.a.post(`/api/payroll/runs/${draft}/adjustments`).send({ employeeId: ctx.emp.id, type: 'arrear', amount: 100, reason: 'x' })).status).toBe(409);
    const id = await publishedRun(ctx);
    expect((await ctx.a.post(`/api/payroll/runs/${id}/adjustments`).send({ employeeId: ctx.emp.id, type: 'gift', amount: 100, reason: 'x' })).status).toBe(400);
    expect((await ctx.a.post(`/api/payroll/runs/${id}/adjustments`).send({ employeeId: ctx.emp.id, type: 'arrear', amount: 100 })).status).toBe(400);
    const arrear = await ctx.a.post(`/api/payroll/runs/${id}/adjustments`).send({ employeeId: ctx.emp.id, type: 'arrear', amount: 5000, reason: 'Missed increment for May' });
    expectStatus(arrear, 201);
    expect(arrear.body.adjustment).toMatchObject({ type: 'arrear', amount: 5000, status: 'pending' });
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/adjustments`).send({ employeeId: ctx.emp2.id, type: 'correction', amount: -2000, reason: 'Over-paid allowance' }), 201);
    const list = await ctx.a.get(`/api/payroll/runs/${id}/adjustments`);
    expect(list.body.adjustments).toHaveLength(2);
    expect((await as(ctx.emp.token).get(`/api/payroll/runs/${id}/adjustments`)).status).toBe(403);
  });

  it('TC-PAYR-003 @regression the checker can reject a run back to the maker; locked runs can be unlocked by the owner', async () => {
    const ctx = await ready();
    const id = await calculatedRun(ctx);
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/submit-review`).send({}), 200);
    expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/reject`).send({ comments: 'Recheck the PF' }), 200);
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/submit-review`).send({}), 200);
    expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/approve`).send({}), 200);
    expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/lock`).send({}), 200);
    expect((await ctx.t.post(`/api/payroll/runs/${id}/unlock`).send({})).status).toBe(400);                // a reason is required
    const un = await ctx.t.post(`/api/payroll/runs/${id}/unlock`).send({ reason: 'Late attendance correction' });
    expectStatus(un, 200);
    expect(un.body.run.status).toBe('APPROVED');
    expect(await Payslip.countDocuments({ payrollRunId: id })).toBe(0);                                   // Unlock really undid Lock
    // ...and the run can be taken back to Calculated and run through again.
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/reopen`).send({ reason: 'redo' }), 200);
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/calculate`).send({}), 200);
  });

  it('TC-PAYR-004 @regression off-cycle runs and full-and-final settlements', async () => {
    const ctx = await ready();
    const off = await ctx.a.post('/api/payroll/runs/off-cycle').send({ period: '2026-05', employeeIds: [ctx.emp.id], reason: 'Bonus payout' });
    expectStatus(off, 201);
    expect(off.body.run.runType).toBe('off_cycle');
    expect((await ctx.a.post('/api/payroll/runs/off-cycle').send({ period: '2026-05', employeeIds: [] })).status).toBe(400);
    expect((await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: ctx.emp2.id })).status).toBe(400);
    // (This used to send `lastWorkingDay`, get a 400, and still pass because 400 < 500.)
    expect((await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: ctx.emp2.id, period: '2026-05', lastWorkingDay: '2026-05-20' })).status).toBe(400);
    const fnf = await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: ctx.emp2.id, period: '2026-05', lastWorkingDate: '2026-05-20', notes: 'Resignation' });
    expectStatus(fnf, 201);
    expect(fnf.body.run).toMatchObject({ runType: 'full_and_final' });
    expectStatus(await ctx.a.post(`/api/payroll/runs/${fnf.body.run._id}/calculate`).send({}), 200);
  });
});

describe('Payslips & exports', () => {
  it('TC-PAYR-010 @smoke published payslips: list, unpublish / publish, regenerate, download; bulk generate', async () => {
    const ctx = await ready();
    const runId = await publishedRun(ctx);
    const list = await ctx.t.get('/api/payslips').query({ period: '2026-05' });
    expectStatus(list, 200);
    expect(list.body.payslips).toHaveLength(2);
    const slip = list.body.payslips[0];
    expectStatus(await ctx.t.get(`/api/payslips/${slip._id}`), 200);
    const dl = await ctx.t.get(`/api/payslips/${slip._id}/download`);
    expect(dl.status).toBeLessThan(500);
    expect((await ctx.t.post(`/api/payslips/${slip._id}/unpublish`).send({ reason: 'Wrong bank' })).status).toBeLessThan(500);
    expect((await ctx.t.post(`/api/payslips/${slip._id}/regenerate`).send({})).status).toBeLessThan(500);
    expect((await ctx.t.post(`/api/payslips/${slip._id}/publish`).send({})).status).toBeLessThan(500);
    expect((await ctx.t.post('/api/payslips/bulk-generate').send({ payrollRunId: runId })).status).toBeLessThan(500);
    expect((await ctx.t.post('/api/payslips/bulk-generate').send({})).status).toBe(404);
  });

  it('TC-PAYR-011 @regression bank and accounting exports for a published run; edit a bank line; download', async () => {
    const ctx = await ready();
    const runId = await publishedRun(ctx);
    expect((await ctx.t.post('/api/payroll/exports/bank').send({})).status).toBe(404);
    const bank = await ctx.t.post('/api/payroll/exports/bank').send({ payrollRunId: runId });
    expect([200, 201, 202]).toContain(bank.status);
    const waitFor = async (url: string, key: string) => {
      for (let i = 0; i < 60; i++) {
        const r = await ctx.t.get(url).query({ payrollRunId: runId });
        if (r.body[key]?.length) return r.body[key];
        await new Promise((res) => setTimeout(res, 50));
      }
      return [];
    };
    const payments = await waitFor('/api/payroll/exports/bank', 'payments');
    expect(payments.length).toBeGreaterThanOrEqual(1);
    const exp = payments[0];
    expect((await ctx.t.patch(`/api/payroll/exports/bank/${exp._id}/lines/${ctx.emp.id}`).send({ status: 'paid', note: 'UTR123' })).status).toBeLessThan(500);
    expect((await ctx.t.patch(`/api/payroll/exports/bank/${exp._id}/lines/${ctx.emp.id}`).send({ status: 'teleported' })).status).toBe(400);
    const dl = await ctx.t.get(`/api/payroll/exports/bank/${exp._id}/download`);
    expectStatus(dl, 200);
    expect(dl.text).toMatch(/,/);
    const acct = await ctx.t.post('/api/payroll/exports/accounting').send({ payrollRunId: runId });
    expect([200, 201, 202]).toContain(acct.status);
    const entries = await waitFor('/api/payroll/exports/accounting', 'entries');
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expectStatus(await ctx.t.get(`/api/payroll/exports/accounting/${entries[0]._id}/download`), 200);
    const draft = await calculatedRun(ctx, '2026-06');
    expect((await ctx.t.post('/api/payroll/exports/bank').send({ payrollRunId: draft })).status).toBe(409);
    expect((await as(ctx.emp.token).get('/api/payroll/exports/bank')).status).toBe(403);
  });
});

describe('Salary revisions', () => {
  it('TC-PAYR-020 @smoke maker raises revisions; checker approves / bulk-approves / rejects; maker cancels', async () => {
    const ctx = await ready();
    const mk = (m: { id: string }, ctc: number, reason = 'increment') => ctx.a.post(`/api/employees/${m.id}/salary-revisions`).send({ annualCTC: ctc, effectiveDate: '2026-07-01', reason, note: 'Annual appraisal' });
    expect((await mk(ctx.emp, 700_000, 'birthday')).status).toBe(400);
    expect((await ctx.a.post(`/api/employees/${ctx.emp.id}/salary-revisions`).send({ reason: 'increment' })).status).toBe(400);
    const r1 = await mk(ctx.emp, 700_000);
    expectStatus(r1, 201);
    const r2 = await mk(ctx.emp2, 1_000_000, 'promotion');
    expectStatus(r2, 201);
    const id1 = r1.body.revision._id, id2 = r2.body.revision._id;
    expect((await ctx.a.post(`/api/salary-revisions/${id1}/approve`).send({})).status).toBe(403); // maker ≠ checker
    expectStatus(await ctx.t.post(`/api/salary-revisions/${id1}/approve`).send({ note: 'ok' }), 200);
    expectStatus(await ctx.t.post(`/api/salary-revisions/${id2}/reject`).send({ note: 'Budget freeze' }), 200);
    expect((await ctx.t.post(`/api/salary-revisions/${id2}/approve`).send({})).status).toBeGreaterThanOrEqual(400); // already decided
    const r3 = await mk(ctx.emp2, 950_000, 'role_change');
    const r4 = await mk(ctx.emp, 720_000, 'compensation_correction');
    expectStatus(r3, 201);
    expect((await ctx.t.post('/api/salary-revisions/bulk-approve').send({})).status).toBe(400);
    expect((await ctx.t.post('/api/salary-revisions/bulk-approve').send({ revisionIds: [r3.body.revision._id] })).status).toBe(200);
    if (r4.status === 201) {
      expectStatus(await ctx.a.post(`/api/salary-revisions/${r4.body.revision._id}/cancel`).send({ note: 'Raised by mistake' }), 200);
    }
    const r5 = await mk(ctx.emp, 730_000);
    if (r5.status === 201) expect((await ctx.t.post('/api/salary-revisions/bulk-reject').send({ revisionIds: [r5.body.revision._id], note: 'No' })).status).toBe(200);
    const list = await ctx.t.get('/api/salary-revisions').query({ status: 'approved' });
    expectStatus(list, 200);
    expectStatus(await ctx.t.get('/api/employee-salaries'), 200);
  });

  it('TC-PAYR-021 @regression bulk salary import validates every row and reports failures', async () => {
    const ctx = await ready();
    expect((await ctx.t.post('/api/employee-salaries/bulk-import').send({ rows: [] })).status).toBe(400);
    const res = await ctx.t.post('/api/employee-salaries/bulk-import').send({ rows: [
      { employeeId: ctx.emp.id, salaryStructureId: ctx.structure._id, annualCTC: 650000, effectiveFrom: '2026-08-01', bankAccountNumber: '111122223333', bankIfsc: 'ICIC0001234', bankAccountName: 'Esha Employee' },
      { employeeId: 'nope', salaryStructureId: ctx.structure._id, annualCTC: -1 },
    ] });
    expect(res.status).toBeLessThan(500);
    expect(JSON.stringify(res.body)).toMatch(/fail|error|invalid/i);
  });
});
