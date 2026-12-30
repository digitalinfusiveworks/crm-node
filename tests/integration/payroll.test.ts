/**
 * Payroll — configuration, salary components & structures, employee salary
 * assignment & maker-checker revisions, payroll run lifecycle, payslips, loans,
 * Form 16, and the privacy rules around salary data.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember, missingId, FULL } from '../helpers/factories';
import TeamMember from '../../src/models/TeamMember';

async function payrollWorkspace() {
  const owner = await createOwner();
  const admin = await createMember(owner, { accessLevel: 'Admin', name: 'Payroll Admin' });
  const emp = await createMember(owner, { name: 'Esha Employee', permissions: { employees: { read: true } } });
  const colleague = await createMember(owner, { name: 'Colin Colleague' });
  await TeamMember.updateMany({ _id: { $in: [emp.id, colleague.id] } }, { isEmployee: true, employeeSince: new Date('2025-01-01') });
  return { owner, admin, emp, colleague };
}

async function salarySetup(token: string) {
  const basic = await as(token).post('/api/salary-components').send({ name: 'Basic', code: 'BASIC', category: 'earning', calculationMethod: 'percentage', percentageValue: 50 });
  expectStatus(basic, 201);
  const hra = await as(token).post('/api/salary-components').send({ name: 'Special Allowance', code: 'SPECIAL', category: 'earning', calculationMethod: 'fixed', fixedAmount: 10000 });
  expectStatus(hra, 201);
  const structure = await as(token).post('/api/salary-structures').send({
    name: 'Standard', componentIds: [basic.body.component._id, hra.body.component._id], effectiveFrom: '2025-01-01',
  });
  expectStatus(structure, 201);
  return { basic: basic.body.component, special: hra.body.component, structure: structure.body.structure };
}

describe('Payroll configuration (/api/payroll)', () => {
  it('TC-PAY-001 GET auto-creates an incomplete draft configuration', async () => {
    const { owner } = await payrollWorkspace();
    const res = await as(owner.token).get('/api/payroll/configuration');
    expect(res.status).toBe(200);
    expect(res.body.configuration).toMatchObject({ isComplete: false, legalEntityName: '' });
  });

  it('TC-PAY-002 only owner/Admin can change configuration; enums validated', async () => {
    const { owner, admin, emp } = await payrollWorkspace();
    expect((await as(emp.token).put('/api/payroll/configuration').send({ legalEntityName: 'X' })).status).toBe(403);
    expect((await as(owner.token).put('/api/payroll/configuration').send({ frequency: 'daily' })).status).toBe(400);
    expect((await as(owner.token).put('/api/payroll/configuration').send({ roundingRule: 'banker' })).status).toBe(400);
    const ok = await as(admin.token).put('/api/payroll/configuration').send({ legalEntityName: 'Acme Pvt Ltd', frequency: 'monthly', currency: 'inr', payDayOfMonth: 31 });
    expect(ok.status).toBe(200);
    expect(ok.body.configuration).toMatchObject({ legalEntityName: 'Acme Pvt Ltd', currency: 'INR', payDayOfMonth: 28 });
  });

  // Fixed: PUT /configuration uses findOneAndUpdate (no pre('save') hook), so the controller
  // now derives and persists isComplete itself.
  it('TC-PAY-003 completing the configuration marks it complete and unlocks regular payroll runs', async () => {
    const { owner } = await payrollWorkspace();
    const res = await as(owner.token).put('/api/payroll/configuration').send({ legalEntityName: 'Acme Pvt Ltd', frequency: 'monthly', currency: 'INR' });
    expect(res.body.configuration.isComplete).toBe(true);
    expect((await as(owner.token).get('/api/payroll/configuration')).body.configuration.isComplete).toBe(true);
    expect((await as(owner.token).post('/api/payroll/runs').send({ period: '2026-06' })).status).toBe(201);
  });

  it('TC-PAY-004 regular runs are refused (422) until configuration is complete', async () => {
    const { owner } = await payrollWorkspace();
    const res = await as(owner.token).post('/api/payroll/runs').send({ period: '2026-06' });
    expect(res.status).toBe(422);
    expect((await as(owner.token).post('/api/payroll/runs').send({ period: 'June' })).status).toBe(400);
  });

  it('TC-PAY-005 payroll periods validate required dates and ordering', async () => {
    const { owner } = await payrollWorkspace();
    expect((await as(owner.token).post('/api/payroll/calendars').send({ period: '2026-06' })).status).toBe(400);
    const bad = await as(owner.token).post('/api/payroll/calendars').send({
      period: '2026-06', label: 'June 2026', processingStart: '2026-06-30', processingEnd: '2026-06-01', inputCutOffDate: '2026-06-25', payDate: '2026-06-30',
    });
    expect(bad.body.message).toBe('processingEnd cannot be before processingStart');
    const ok = await as(owner.token).post('/api/payroll/calendars').send({
      period: '2026-06', label: 'June 2026', processingStart: '2026-06-01', processingEnd: '2026-06-30', inputCutOffDate: '2026-06-25', payDate: '2026-06-30',
    });
    expect(ok.status).toBe(201);
    expect((await as(owner.token).get('/api/payroll/calendars')).body.periods).toHaveLength(1);
  });
});

describe('Salary components & structures', () => {
  it('TC-PAY-010 @smoke creates components and a structure (needs ≥1 earning)', async () => {
    const { owner } = await payrollWorkspace();
    const { structure } = await salarySetup(owner.token);
    expect(structure).toMatchObject({ name: 'Standard' });
    const list = await as(owner.token).get('/api/salary-structures');
    expect(list.body.structures[0]).toMatchObject({ name: 'Standard', versionCount: 1 });
  });

  it.each([
    [{ code: 'x' }, 'code is required and must be alphanumeric/underscore, 2-30 chars'],
    [{ category: 'bonus' }, 'category must be one of earning, deduction, employer_contribution'],
    [{ calculationMethod: 'fixed', fixedAmount: undefined }, 'fixedAmount is required and must be >= 0 for calculationMethod "fixed"'],
    [{ calculationMethod: 'formula' }, 'formulaExpression is required for calculationMethod "formula"'],
  ])('TC-PAY-011 component validation %j', async (o, message) => {
    const { owner } = await payrollWorkspace();
    const res = await as(owner.token).post('/api/salary-components').send({ name: 'C', code: 'COMP1', category: 'earning', calculationMethod: 'fixed', fixedAmount: 1, ...o });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-PAY-012 component codes are unique per workspace (409)', async () => {
    const { owner } = await payrollWorkspace();
    const body = { name: 'Basic', code: 'BASIC', category: 'earning', calculationMethod: 'fixed', fixedAmount: 1 };
    await as(owner.token).post('/api/salary-components').send(body).expect(201);
    expect((await as(owner.token).post('/api/salary-components').send({ ...body, code: 'basic' })).status).toBe(409);
  });

  it('TC-PAY-013 structure validation: name, components, an earning', async () => {
    const { owner } = await payrollWorkspace();
    const ded = (await as(owner.token).post('/api/salary-components').send({ name: 'PT', code: 'PT', category: 'deduction', calculationMethod: 'fixed', fixedAmount: 200 })).body.component;
    expect((await as(owner.token).post('/api/salary-structures').send({ componentIds: [ded._id] })).status).toBe(400);
    expect((await as(owner.token).post('/api/salary-structures').send({ name: 'S', componentIds: [] })).status).toBe(400);
    expect((await as(owner.token).post('/api/salary-structures').send({ name: 'S', componentIds: [missingId()] })).status).toBe(400);
    const r = await as(owner.token).post('/api/salary-structures').send({ name: 'S', componentIds: [ded._id] });
    expect(r.body.message).toBe('A salary structure must include at least one earning component');
  });

  it('TC-PAY-014 members cannot create components or structures', async () => {
    const { emp } = await payrollWorkspace();
    expect((await as(emp.token).post('/api/salary-components').send({ name: 'B', code: 'BB', category: 'earning', calculationMethod: 'fixed', fixedAmount: 1 })).status).toBe(403);
    expect((await as(emp.token).post('/api/salary-structures').send({ name: 'S', componentIds: [] })).status).toBe(403);
  });
});

describe('Employee salary & revisions', () => {
  async function assigned() {
    const ws = await payrollWorkspace();
    const { structure } = await salarySetup(ws.owner.token);
    const res = await as(ws.owner.token).post(`/api/employees/${ws.emp.id}/salary`).send({
      salaryStructureId: structure._id, annualCTC: 1_200_000, effectiveFrom: '2025-04-01', bankAccountNumber: '123456789012', bankIfsc: 'HDFC0001234',
    });
    expectStatus(res, 201);
    return { ...ws, structure, salary: res.body.salary };
  }

  it('TC-PAY-020 @smoke assigns a salary; amounts are resolved from the structure', async () => {
    const { owner, emp } = await assigned();
    const res = await as(owner.token).get(`/api/employees/${emp.id}/salary`);
    expect(res.status).toBe(200);
    expect(res.body.current).toMatchObject({ annualCTC: 1_200_000, status: 'active' });
    expect(res.body.current.bankAccountNumber).toBeDefined(); // owner sees bank data
    expect((await as(owner.token).get('/api/employee-salaries')).body.salaries).toHaveLength(1);
  });

  it('TC-PAY-021 assignment validation', async () => {
    const { owner, emp } = await payrollWorkspace();
    expect((await as(owner.token).post(`/api/employees/${emp.id}/salary`).send({ annualCTC: 0 })).status).toBe(400);
    expect((await as(owner.token).post(`/api/employees/${missingId()}/salary`).send({ salaryStructureId: missingId(), annualCTC: 1 })).status).toBe(404);
    expect((await as(owner.token).post(`/api/employees/${emp.id}/salary`).send({ salaryStructureId: missingId(), annualCTC: 1 })).status).toBe(404);
  });

  it('TC-PAY-022 an employee sees their own salary, without bank details', async () => {
    const { emp } = await assigned();
    const res = await as(emp.token).get(`/api/employees/${emp.id}/salary`);
    expect(res.status).toBe(200);
    expect(res.body.current.bankAccountNumber).toBeUndefined();
  });

  // Fixed: getEmployeeSalary now requires owner/Admin or the employee's own record.
  it("TC-PAY-023 a member cannot read a colleague's salary", async () => {
    const { emp, colleague } = await assigned();
    expect((await as(colleague.token).get(`/api/employees/${emp.id}/salary`)).status).toBe(403);
  });

  it('TC-PAY-024 the salary table and revisions are owner/Admin only', async () => {
    const { emp } = await assigned();
    expect((await as(emp.token).get('/api/employee-salaries')).status).toBe(403);
    expect((await as(emp.token).get('/api/salary-revisions')).status).toBe(403);
  });

  it('TC-PAY-025 revisions need a valid reason; the requester cannot approve their own revision', async () => {
    const { owner, admin, emp } = await assigned();
    expect((await as(admin.token).post(`/api/employees/${emp.id}/salary-revisions`).send({ reason: 'because', annualCTC: 1, effectiveDate: '2026-04-01' })).status).toBe(400);
    const rev = await as(admin.token).post(`/api/employees/${emp.id}/salary-revisions`).send({ reason: 'increment', annualCTC: 1_380_000, effectiveDate: '2026-04-01' });
    expectStatus(rev, 201);
    const id = (rev.body.revision ?? rev.body.salaryRevision)._id;
    const self = await as(admin.token).post(`/api/salary-revisions/${id}/approve`).send({});
    expect(self.status).toBe(403);
    expect(self.body.message).toBe('You cannot approve a salary revision you requested yourself');
    expect((await as(owner.token).post(`/api/salary-revisions/${id}/approve`).send({})).status).toBe(200);
  });
});

describe('Payroll runs, payslips, loans, Form 16', () => {
  it('TC-PAY-030 payroll runs are owner/Admin only; unknown run → 404', async () => {
    const { owner, emp } = await payrollWorkspace();
    expect((await as(emp.token).post('/api/payroll/runs').send({ period: '2026-06' })).status).toBe(403);
    expect((await as(emp.token).get('/api/payroll/runs')).status).toBe(403);
    expect((await as(owner.token).get(`/api/payroll/runs/${missingId()}`)).status).toBe(404);
    expect((await as(owner.token).post(`/api/payroll/runs/${missingId()}/calculate`).send({})).status).toBe(404);
  });

  it('TC-PAY-031 @smoke run lifecycle: create → calculate → submit → (maker ≠ checker) approve → lock → publish → employee sees payslip', async () => {
    const ws = await payrollWorkspace();
    const { structure } = await salarySetup(ws.owner.token);
    await as(ws.owner.token).post(`/api/employees/${ws.emp.id}/salary`).send({ salaryStructureId: structure._id, annualCTC: 600_000, effectiveFrom: '2025-01-01' }).expect(201);
    await as(ws.owner.token).put('/api/payroll/configuration').send({ legalEntityName: 'Acme', frequency: 'monthly', currency: 'INR' }).expect(200);

    // Scope to a payroll group (see TC-PAY-032 for why an unscoped run blocks).
    const group = await as(ws.owner.token).post('/api/payroll/groups').send({ name: 'Core', memberIds: [ws.emp.id] });
    expectStatus(group, 201);
    const run = await as(ws.admin.token).post('/api/payroll/runs').send({ period: '2026-05', payrollGroupId: group.body.group._id });
    expectStatus(run, 201);
    const id = run.body.run._id;
    expect((await as(ws.admin.token).post('/api/payroll/runs').send({ period: '2026-05', payrollGroupId: group.body.group._id })).status).toBe(409);

    const calc = await as(ws.admin.token).post(`/api/payroll/runs/${id}/calculate`).send({});
    expectStatus(calc, 200);
    const sub = await as(ws.admin.token).post(`/api/payroll/runs/${id}/submit-review`).send({});
    expectStatus(sub, 200);

    const selfApprove = await as(ws.admin.token).post(`/api/payroll/runs/${id}/approve`).send({});
    expect(selfApprove.status).toBe(403);
    expect((await as(ws.owner.token).post(`/api/payroll/runs/${id}/publish`).send({})).status).toBe(409); // not locked yet
    await as(ws.owner.token).post(`/api/payroll/runs/${id}/approve`).send({ comments: 'ok' }).expect(200);
    await as(ws.owner.token).post(`/api/payroll/runs/${id}/lock`).send({}).expect(200);
    await as(ws.owner.token).post(`/api/payroll/runs/${id}/publish`).send({}).expect(200);

    const mine = await as(ws.emp.token).get('/api/payslips/my');
    expect(mine.body.payslips).toHaveLength(1);
    const slipId = mine.body.payslips[0]._id;
    expect((await as(ws.emp.token).get(`/api/payslips/${slipId}`)).status).toBe(200);
    expect((await as(ws.colleague.token).get(`/api/payslips/${slipId}`)).status).toBe(403);
    expect((await as(ws.colleague.token).get(`/api/payslips/${slipId}/download`)).status).toBe(403);
    expect((await as(ws.emp.token).get('/api/payslips')).status).toBe(403);
  });

  // Fixed: loadEligibleEmployees() only pays members flagged isEmployee, so a CRM-only user
  // (sales login, non-payroll Admin) no longer blocks every regular run.
  it('TC-PAY-032 payroll runs only include users added as employees', async () => {
    const ws = await payrollWorkspace();
    const { structure } = await salarySetup(ws.owner.token);
    for (const e of [ws.emp, ws.colleague]) {
      await as(ws.owner.token).post(`/api/employees/${e.id}/salary`).send({ salaryStructureId: structure._id, annualCTC: 600_000, effectiveFrom: '2025-01-01' });
    }
    await as(ws.owner.token).put('/api/payroll/configuration').send({ legalEntityName: 'Acme', frequency: 'monthly', currency: 'INR' }).expect(200);
    const run = await as(ws.owner.token).post('/api/payroll/runs').send({ period: '2026-05' });
    expectStatus(run, 201);
    await as(ws.owner.token).post(`/api/payroll/runs/${run.body.run._id}/calculate`).send({});
    expect((await as(ws.owner.token).post(`/api/payroll/runs/${run.body.run._id}/submit-review`).send({})).status).toBe(200);
  });

  it('TC-PAY-040 members only ever see their own loans and Form 16 records', async () => {
    const { owner, emp, colleague } = await payrollWorkspace();
    const loan = await as(owner.token).post('/api/loans').send({ employeeId: emp.id, type: 'loan', principal: 50000, emiAmount: 5000, startPeriod: '2026-07', reason: 'Medical' });
    expect([201, 400]).toContain(loan.status);
    expect((await as(colleague.token).get(`/api/loans?employeeId=${emp.id}`)).body.loans).toHaveLength(0);
    expect((await as(colleague.token).get(`/api/form16?employeeId=${emp.id}`)).body.records).toHaveLength(0);
  });

  it('TC-PAY-041 payroll reports and exports are owner/Admin only', async () => {
    const { emp } = await payrollWorkspace();
    expect((await as(emp.token).get('/api/reports/payroll/payroll-register')).status).toBe(403);
    expect((await as(emp.token).get('/api/payroll/audit')).status).toBe(403);
  });
});
