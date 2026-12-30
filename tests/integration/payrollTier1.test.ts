/**
 * Payroll "can I actually finish one run?" blockers:
 *   TC-PAY-050/051  maker-checker: a solo owner can self-approve, but only when no other Admin exists
 *   TC-PAY-052      a future-dated (or later-than-period) salary revision never strips the salary
 *   TC-PAY-053      a stale isComplete flag self-heals
 *   TC-PAY-054      an explicit off-cycle selection still works for someone not flagged isEmployee
 * (TC-PAY-003 / TC-PAY-032 in payroll.test.ts cover config completion and employee-only runs.)
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import TeamMember from '../../src/models/TeamMember';
import PayrollConfiguration from '../../src/models/PayrollConfiguration';
import EmployeeSalary from '../../src/models/EmployeeSalary';

async function workspace(opts: { withAdmin: boolean }) {
  const owner = await createOwner();
  const admin = opts.withAdmin ? await createMember(owner, { accessLevel: 'Admin', name: 'Payroll Admin' }) : null;
  const emp = await createMember(owner, { name: 'Esha Employee' });
  await TeamMember.updateOne({ _id: emp.id }, { isEmployee: true, employeeSince: new Date('2025-01-01') });
  const t = as(owner.token);

  const basic = (await t.post('/api/salary-components').send({ name: 'Basic', code: 'BASIC', category: 'earning', calculationMethod: 'percentage', percentageValue: 50 })).body.component;
  const special = (await t.post('/api/salary-components').send({ name: 'Special', code: 'SPECIAL', category: 'earning', calculationMethod: 'fixed', fixedAmount: 10000 })).body.component;
  const structure = (await t.post('/api/salary-structures').send({ name: 'Standard', componentIds: [basic._id, special._id], effectiveFrom: '2025-01-01' })).body.structure;
  expectStatus(await t.post(`/api/employees/${emp.id}/salary`).send({ salaryStructureId: structure._id, annualCTC: 600_000, effectiveFrom: '2025-01-01', bankAccountNumber: '123456789012', bankIfsc: 'HDFC0001234', bankAccountName: 'Esha' }), 201);
  expectStatus(await t.put('/api/payroll/configuration').send({ legalEntityName: 'Acme Pvt Ltd', frequency: 'monthly', currency: 'INR' }), 200);
  return { owner, admin, emp, t, structure };
}

async function submittedRun(ws: Awaited<ReturnType<typeof workspace>>, period = '2026-05') {
  const run = await ws.t.post('/api/payroll/runs').send({ period });
  expectStatus(run, 201);
  const id = run.body.run._id as string;
  expectStatus(await ws.t.post(`/api/payroll/runs/${id}/calculate`).send({}), 200);
  expectStatus(await ws.t.post(`/api/payroll/runs/${id}/submit-review`).send({}), 200);
  return id;
}

describe('Maker-checker for a solo owner', () => {
  it('TC-PAY-050 a one-person workspace (owner only, no other Admin) can approve its own run — and it is recorded', async () => {
    const ws = await workspace({ withAdmin: false });
    const id = await submittedRun(ws);
    const approve = await ws.t.post(`/api/payroll/runs/${id}/approve`).send({ comments: 'looks right' });
    expectStatus(approve, 200);
    const last = approve.body.run.approvals[approve.body.run.approvals.length - 1];
    expect(last.action).toBe('APPROVED');
    expect(last.comments).toContain('looks right');
    expect(last.comments).toContain('Self-approved');
    expectStatus(await ws.t.post(`/api/payroll/runs/${id}/lock`).send({}), 200); // the run can now actually finish
  });

  it('TC-PAY-051 segregation of duties still holds whenever another Admin exists', async () => {
    const ws = await workspace({ withAdmin: true });
    const id = await submittedRun(ws); // prepared by the owner
    const self = await ws.t.post(`/api/payroll/runs/${id}/approve`).send({});
    expect(self.status).toBe(403);
    expect(self.body.message).toMatch(/segregation of duties/i);
    expectStatus(await as(ws.admin!.token).post(`/api/payroll/runs/${id}/approve`).send({}), 200);
  });

  it('TC-PAY-051b an Admin who prepared a run can never self-approve; the owner can approve it', async () => {
    const ws = await workspace({ withAdmin: true });
    const run = await as(ws.admin!.token).post('/api/payroll/runs').send({ period: '2026-05' });
    expectStatus(run, 201);
    const id = run.body.run._id;
    expectStatus(await as(ws.admin!.token).post(`/api/payroll/runs/${id}/calculate`).send({}), 200);
    expectStatus(await as(ws.admin!.token).post(`/api/payroll/runs/${id}/submit-review`).send({}), 200);
    expect((await as(ws.admin!.token).post(`/api/payroll/runs/${id}/approve`).send({})).status).toBe(403);
    expectStatus(await ws.t.post(`/api/payroll/runs/${id}/approve`).send({}), 200);
  });
});

describe('Salary selection by effective window', () => {
  it('TC-PAY-052 a future-dated revision does not leave the employee without a salary', async () => {
    const ws = await workspace({ withAdmin: true });
    // Raise effective well after the run period. Owner requests, Admin approves (requester != approver).
    const rev = await ws.t.post(`/api/employees/${ws.emp.id}/salary-revisions`).send({ reason: 'increment', annualCTC: 900_000, effectiveDate: '2027-01-01', salaryStructureId: ws.structure._id });
    expectStatus(rev, 201);
    expectStatus(await as(ws.admin!.token).post(`/api/salary-revisions/${rev.body.revision._id}/approve`).send({}), 200);

    const run = await ws.t.post('/api/payroll/runs').send({ period: '2026-05' });
    expectStatus(run, 201);
    const id = run.body.run._id;
    expectStatus(await ws.t.post(`/api/payroll/runs/${id}/calculate`).send({}), 200);
    const rows = (await ws.t.get(`/api/payroll/runs/${id}/employees`)).body.employees;
    expect(rows).toHaveLength(1);
    expect(rows[0].status).not.toBe('EXCEPTION');
    expect(rows[0].employeeSalaryId).toBeTruthy();
    const codes = (await ws.t.get(`/api/payroll/runs/${id}/exceptions`)).body.exceptions.map((e: any) => e.code);
    expect(codes).not.toContain('MISSING_SALARY_STRUCTURE');
    // The run must have used the salary row that is actually in force in May 2026 (the original one),
    // not the 2027 row that hasn't started.
    const original = await EmployeeSalary.findOne({ employeeId: ws.emp.id, effectiveFrom: new Date('2025-01-01') }).lean();
    expect(String(rows[0].employeeSalaryId)).toBe(String(original!._id));
  });

  it('TC-PAY-052b processing an earlier period after a later raise still uses the salary that was in force', async () => {
    const ws = await workspace({ withAdmin: true });
    const rev = await ws.t.post(`/api/employees/${ws.emp.id}/salary-revisions`).send({ reason: 'increment', annualCTC: 1_200_000, effectiveDate: '2026-03-01', salaryStructureId: ws.structure._id });
    expectStatus(rev, 201);
    expectStatus(await as(ws.admin!.token).post(`/api/salary-revisions/${rev.body.revision._id}/approve`).send({}), 200);

    const run = await ws.t.post('/api/payroll/runs').send({ period: '2025-11' }); // before the raise
    expectStatus(run, 201);
    const id = run.body.run._id;
    expectStatus(await ws.t.post(`/api/payroll/runs/${id}/calculate`).send({}), 200);
    const rows = (await ws.t.get(`/api/payroll/runs/${id}/employees`)).body.employees;
    expect(rows[0].status).not.toBe('EXCEPTION');
    const original = await EmployeeSalary.findOne({ employeeId: ws.emp.id, effectiveFrom: new Date('2025-01-01') }).lean();
    const raised = await EmployeeSalary.findOne({ employeeId: ws.emp.id, effectiveFrom: new Date('2026-03-01') }).lean();
    expect(String(rows[0].employeeSalaryId)).toBe(String(original!._id)); // pre-raise period → pre-raise salary

    const after = await ws.t.post('/api/payroll/runs').send({ period: '2026-05' }); // after the raise
    const afterId = after.body.run._id;
    await ws.t.post(`/api/payroll/runs/${afterId}/calculate`).send({}).expect(200);
    const afterRows = (await ws.t.get(`/api/payroll/runs/${afterId}/employees`)).body.employees;
    expect(String(afterRows[0].employeeSalaryId)).toBe(String(raised!._id)); // post-raise period → raised salary
  });
});

describe('Configuration completeness & explicit selections', () => {
  it('TC-PAY-053 a configuration saved before the fix (full fields, stale isComplete=false) self-heals on read and does not block runs', async () => {
    const ws = await workspace({ withAdmin: false });
    await PayrollConfiguration.updateOne({ workspaceId: ws.owner.id }, { isComplete: false }); // simulate legacy data
    expect((await ws.t.get('/api/payroll/configuration')).body.configuration.isComplete).toBe(true);
    await PayrollConfiguration.updateOne({ workspaceId: ws.owner.id }, { isComplete: false });
    expectStatus(await ws.t.post('/api/payroll/runs').send({ period: '2026-07' }), 201); // gate derives it, never trusts the stale flag
  });

  it('TC-PAY-054 an explicit off-cycle selection still works for a member not flagged isEmployee (e.g. just removed)', async () => {
    const ws = await workspace({ withAdmin: false });
    await TeamMember.updateOne({ _id: ws.emp.id }, { isEmployee: false });
    // A regular run now has nobody to pay...
    const regular = await ws.t.post('/api/payroll/runs').send({ period: '2026-05' });
    expectStatus(regular, 201);
    expect((await ws.t.post(`/api/payroll/runs/${regular.body.run._id}/calculate`).send({})).status).toBe(422);
    // ...but naming the person explicitly is a deliberate choice and is honoured.
    const off = await ws.t.post('/api/payroll/runs/off-cycle').send({ period: '2026-05', employeeIds: [ws.emp.id] });
    expectStatus(off, 201);
    const calc = await ws.t.post(`/api/payroll/runs/${off.body.run._id}/calculate`).send({});
    expectStatus(calc, 200);
    expect(calc.body.run.totals.employeeCount).toBe(1);
  });
});
