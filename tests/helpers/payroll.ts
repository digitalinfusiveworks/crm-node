/** Shared payroll fixtures: a workspace with two salaried employees in a payroll group. */
import { as, expectStatus } from './api';
import { createOwner, createMember } from './factories';
import TeamMember from '../../src/models/TeamMember';

export async function ready() {
  const owner = await createOwner();
  const admin = await createMember(owner, { accessLevel: 'Admin', name: 'Payroll Admin' });
  const emp = await createMember(owner, { name: 'Esha Employee' });
  const emp2 = await createMember(owner, { name: 'Farah Second' });
  await TeamMember.updateMany({ _id: { $in: [emp.id, emp2.id] } }, { isEmployee: true, employeeSince: new Date('2025-01-01') });
  const t = as(owner.token), a = as(admin.token);
  const basic = (await t.post('/api/salary-components').send({ name: 'Basic', code: 'BASIC', category: 'earning', calculationMethod: 'percentage', percentageValue: 50 })).body.component;
  const special = (await t.post('/api/salary-components').send({ name: 'Special', code: 'SPECIAL', category: 'earning', calculationMethod: 'fixed', fixedAmount: 10000 })).body.component;
  const pf = await t.post('/api/salary-components').send({ name: 'PF', code: 'PF', category: 'deduction', calculationMethod: 'fixed', fixedAmount: 1800 });
  const structure = (await t.post('/api/salary-structures').send({ name: 'Standard', componentIds: [basic._id, special._id, ...(pf.body.component ? [pf.body.component._id] : [])], effectiveFrom: '2025-01-01' })).body.structure;
  for (const [m, ctc] of [[emp, 600_000], [emp2, 900_000]] as const) {
    expectStatus(await t.post(`/api/employees/${m.id}/salary`).send({ salaryStructureId: structure._id, annualCTC: ctc, effectiveFrom: '2025-01-01', bankDetails: { accountNumber: '123456789012', ifsc: 'HDFC0001234', accountHolderName: m.id } }), 201);
  }
  await t.put('/api/payroll/configuration').send({ legalEntityName: 'Acme Pvt Ltd', frequency: 'monthly', currency: 'INR' });
  const group = (await t.post('/api/payroll/groups').send({ name: 'Core', memberIds: [emp.id, emp2.id] })).body.group;
  return { owner, admin, emp, emp2, t, a, structure, group };
}

export async function calculatedRun(ctx: PayrollCtx, period = '2026-05') {
  const run = await ctx.a.post('/api/payroll/runs').send({ period, payrollGroupId: ctx.group._id });
  expectStatus(run, 201);
  const id = run.body.run._id;
  expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/calculate`).send({}), 200);
  return id as string;
}

export async function publishedRun(ctx: PayrollCtx, period = '2026-05') {
  const id = await calculatedRun(ctx, period);
  expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/submit-review`).send({}), 200);
  expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/approve`).send({ comments: 'ok' }), 200);
  expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/lock`).send({}), 200);
  expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/publish`).send({}), 200);
  return id;
}

export type PayrollCtx = Awaited<ReturnType<typeof ready>>;
