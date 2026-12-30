/**
 * Fixtures for the pay-accuracy tests: a workspace whose salary is made of FIXED amounts (so expected pay can be
 * computed by hand), plus helpers to seed attendance, leave and reimbursement claims for a month.
 *
 *   BASIC 30,000 + HRA 12,000 = gross 42,000;   PF 1,800 deduction;   net at full attendance = 40,200.
 */
import mongoose from 'mongoose';
import { as, expectStatus } from './api';
import { createOwner, createMember } from './factories';
import TeamMember from '../../src/models/TeamMember';
import Attendance from '../../src/models/Attendance';
import LeaveRequest from '../../src/models/LeaveRequest';
import Expense from '../../src/models/Expense';
import { istDayStart } from '../../src/utils/istDate';

export const PERIOD = '2026-05';            // 21 Mon–Fri days (May 2026: starts on a Friday, 31 days)
export const [Y, M] = PERIOD.split('-').map(Number);

/** Day numbers (1-31) of the month that fall on the given JS weekdays (0=Sun … 6=Sat). */
export function daysOf(weekdays: number[], year = Y, month = M): number[] {
  const out: number[] = [];
  const n = new Date(Date.UTC(year, month, 0)).getUTCDate();
  for (let d = 1; d <= n; d++) if (weekdays.includes(new Date(Date.UTC(year, month - 1, d)).getUTCDay())) out.push(d);
  return out;
}
export const WEEKDAYS = () => daysOf([1, 2, 3, 4, 5]);
export const keyOf = (day: number, year = Y, month = M) => `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

export async function setupWorkspace(opts: { withAdmin?: boolean; employees?: number } = {}) {
  const owner = await createOwner();
  const admin = opts.withAdmin === false ? null : await createMember(owner, { accessLevel: 'Admin', name: 'Payroll Admin' });
  const emps = [];
  for (let i = 0; i < (opts.employees ?? 1); i++) {
    const m = await createMember(owner, { name: `Employee ${i + 1}` });
    await TeamMember.updateOne({ _id: m.id }, { isEmployee: true, employeeSince: new Date('2025-01-01'), joiningDate: new Date('2025-01-01'), employeeCode: `E${i + 1}` });
    emps.push(m);
  }
  const t = as(owner.token);
  const mk = async (body: any) => (await t.post('/api/salary-components').send(body)).body.component;
  const basic = await mk({ name: 'Basic', code: 'BASIC', category: 'earning', calculationMethod: 'fixed', fixedAmount: 30000 });
  const hra = await mk({ name: 'HRA', code: 'HRA', category: 'earning', calculationMethod: 'fixed', fixedAmount: 12000 });
  const pf = await mk({ name: 'PF', code: 'PF', category: 'deduction', calculationMethod: 'fixed', fixedAmount: 1800 });
  const structure = (await t.post('/api/salary-structures').send({ name: 'Std', componentIds: [basic._id, hra._id, pf._id], effectiveFrom: '2025-01-01' })).body.structure;
  expectStatus(await t.put('/api/payroll/configuration').send({ legalEntityName: 'Acme Pvt Ltd', frequency: 'monthly', currency: 'INR' }), 200);
  const ctx = { owner, admin, emps, t, a: admin ? as(admin.token) : t, structure, comps: { basic, hra, pf } };
  for (const e of emps) await assignSalary(ctx, e.id);
  return ctx;
}
export type Ctx = Awaited<ReturnType<typeof setupWorkspace>>;

export async function assignSalary(ctx: Ctx, employeeId: string, over: Record<string, any> = {}) {
  const res = await ctx.t.post(`/api/employees/${employeeId}/salary`).send({
    salaryStructureId: ctx.structure._id, annualCTC: 600_000, effectiveFrom: '2025-01-01',
    bankAccountNumber: '123456789012', bankIfsc: 'HDFC0001234', bankAccountName: 'Test Person', ...over,
  });
  expectStatus(res, 201);
  return res.body;
}

/** One full 8-hour day of attendance for each given day-of-month. */
export async function attend(ctx: Ctx, employeeId: string, days: number[], hours = 8, year = Y, month = M) {
  const docs = days.map((d) => {
    const date = istDayStart(year, month - 1, d);
    return {
      workspaceId: ctx.owner.id, teamMemberId: employeeId, date,
      checkIn: new Date(date.getTime() + 9 * 3600e3), checkOut: new Date(date.getTime() + (9 + hours) * 3600e3),
      hoursWorked: hours, dayStatus: hours >= 8 ? 'present' : hours >= 4 ? 'half_day' : 'absent',
      shiftSnapshot: { name: 'General', startTime: '09:00', endTime: '18:00' },
    };
  });
  if (docs.length) await Attendance.insertMany(docs);
}

export async function approvedLeave(ctx: Ctx, employeeId: string, fromDay: number, toDay: number, totalDays: number, o: { year?: number; month?: number; half?: boolean } = {}) {
  const year = o.year ?? Y; const month = o.month ?? M;
  return LeaveRequest.create({
    workspaceId: ctx.owner.id, requestedBy: employeeId, isLWP: false,
    startDate: istDayStart(year, month - 1, fromDay), endDate: istDayStart(year, month - 1, toDay),
    isHalfDay: !!o.half, totalDays, reason: 'test', status: 'approved',
  });
}

/** An approved, unpaid reimbursement claim (raw insert: the full Expense schema needs many unrelated fields). */
export async function approvedClaim(ctx: Ctx, employeeId: string, amount: number, date: Date) {
  const _id = new mongoose.Types.ObjectId();
  await Expense.collection.insertOne({
    _id, workspaceId: new mongoose.Types.ObjectId(ctx.owner.id), expenseNumber: `EXP-${_id}`, expenseType: 'EMPLOYEE_CLAIM',
    employeeId: new mongoose.Types.ObjectId(employeeId), expenseDate: date, description: 'Taxi', amount, totalAmount: amount, approvedAmount: amount,
    currency: 'INR', status: 'APPROVED', paymentStatus: 'PENDING', accountingStatus: 'PENDING', reimbursementRequired: true, isDeleted: false,
    createdAt: new Date(), updatedAt: new Date(),
  } as any);
  return String(_id);
}

export async function newRun(ctx: Ctx, period = PERIOD, extra: Record<string, any> = {}) {
  const r = await ctx.a.post('/api/payroll/runs').send({ period, ...extra });
  expectStatus(r, 201);
  return r.body.run._id as string;
}
export async function calculate(ctx: Ctx, id: string) {
  const r = await ctx.a.post(`/api/payroll/runs/${id}/calculate`).send({});
  expectStatus(r, 200);
  return r.body.run;
}
export async function rows(ctx: Ctx, id: string) {
  return (await ctx.t.get(`/api/payroll/runs/${id}/employees`).query({ pageSize: 200 })).body.employees as any[];
}
export const line = (row: any, code: string, kind: 'earnings' | 'deductions' = 'earnings') => (row[kind] || []).find((l: any) => l.code === code);

/** Submit (by the maker: the admin, or the owner if there is none) -> approve + lock + publish by the owner. A solo owner self-approves. */
export async function finish(ctx: Ctx, id: string, o: { publish?: boolean; lock?: boolean } = {}) {
  expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/submit-review`).send({}), 200);
  expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/approve`).send({ comments: 'ok' }), 200);
  if (o.lock !== false) expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/lock`).send({}), 200);
  if (o.publish) expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/publish`).send({}), 200);
}
