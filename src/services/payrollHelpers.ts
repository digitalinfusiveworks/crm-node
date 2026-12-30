import { Request } from 'express';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import PayrollAuditLog, { PayrollAuditEntityType } from '../models/PayrollAuditLog';
import PayrollPeriod from '../models/PayrollPeriod';
import PayrollRun from '../models/PayrollRun';
import PayrollEmployee from '../models/PayrollEmployee';
import { sumMoney } from '../utils/payrollMath';

/** Same actor-resolution shape used throughout controllers/expenses.ts — kept local to Payroll rather than importing from there to avoid a cross-module coupling for something this small. */
export function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  const accountType = (req as any).accountType;
  return {
    id: (req as any).userId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
  };
}

export async function resolveActorName(actorId?: any, actorModel?: string): Promise<string> {
  if (!actorId) return 'Someone';
  if (actorModel === 'TeamMember') {
    const m = await TeamMember.findById(actorId).select('name').lean();
    return m?.name || 'Someone';
  }
  const u = await User.findById(actorId).select('name').lean();
  return u?.name || 'Someone';
}

/**
 * Owner OR Role.accessLevel === 'Admin' — Payroll has no granular per-action
 * RBAC strings in this backend's permission model (module + read/write/
 * update/delete only, see config/modules.ts), so the spec's long list of
 * `payroll.*` / `salary.*` permission strings (spec §21) maps onto: any
 * `payroll`/`payslips` module grant controls read/write of records a member
 * is allowed to see (their own), while every sensitive action — approve,
 * lock, unlock, publish, salary/bank visibility, revision approval — is
 * owner/Admin-only, mirroring how Quotations/Invoices and Leave-type CRUD
 * already gate sensitive actions in this codebase (requireOwnerOrAdminAccess).
 */
export async function isOwnerOrAdmin(req: Request): Promise<boolean> {
  const accountType = (req as any).accountType;
  if (accountType === 'owner') return true;
  if (accountType !== 'member') return false;
  const member = await TeamMember.findById((req as any).userId).select('role').populate('role', 'accessLevel').lean();
  return (member?.role as any)?.accessLevel === 'Admin';
}

/**
 * Is there anyone besides `actorId` who could act as the checker on a payroll run -
 * i.e. another active team member whose role is Admin? (The workspace owner is a separate
 * `User` account; callers decide separately whether the owner counts.)
 *
 * Used so segregation of duties is enforced whenever a second approver exists, but a
 * workspace with only an owner (nobody else able to approve) is not locked out of payroll forever.
 */
export async function hasAnotherAdminApprover(workspaceId: any, actorId: any): Promise<boolean> {
  const members = await TeamMember.find({
    invitedBy: workspaceId, isDeleted: false, status: 'active', _id: { $ne: actorId },
  }).select('role').populate('role', 'accessLevel').lean();
  return members.some((m: any) => m.role?.accessLevel === 'Admin');
}

export async function writePayrollAudit(params: {
  workspaceId: any;
  entityType: PayrollAuditEntityType;
  entityId: any;
  action: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
  actorId: any;
  actorModel: 'User' | 'TeamMember';
  actorName: string;
}): Promise<void> {
  try {
    await PayrollAuditLog.create({ ...params, at: new Date() });
  } catch (err) {
    // Audit logging is best-effort — same tolerance as email/S3 elsewhere in
    // this codebase. A logging failure must never block a payroll action.
    console.error('[payroll/audit]', err);
  }
}

/**
 * Payslip numbers are unique per workspace. "PS-{period}-{employeeCode}" alone collides the moment an off-cycle or
 * Full & Final run lands in the same period as the regular run for the same person (which used to blow up Lock
 * half way through). Regular runs keep the familiar format; other run types add a suffix from the run id.
 */
export function payslipNumberFor(run: { _id: any; period: string; runType: string }, row: { employeeId: any; employeeCode?: string | null }): string {
  const code = row.employeeCode || String(row.employeeId).slice(-6);
  const base = `PS-${run.period}-${code}`;
  if (run.runType === 'regular') return base;
  const tag = run.runType === 'full_and_final' ? 'FF' : 'OC';
  return `${base}-${tag}${String(run._id).slice(-4).toUpperCase()}`;
}

/** The calendar entry (PayrollPeriod) mirrors its regular run's status. Best-effort: never blocks a payroll action. */
export async function mirrorPeriodStatus(run: { workspaceId: any; payrollPeriodId?: any; runType: string; status: string; isDeleted?: boolean }): Promise<void> {
  try {
    if (!run.payrollPeriodId || run.runType !== 'regular') return;
    const status = run.isDeleted ? 'draft' : String(run.status).toLowerCase();
    await PayrollPeriod.updateOne({ _id: run.payrollPeriodId, workspaceId: run.workspaceId }, { $set: { status } });
  } catch (err) {
    console.error('[payroll/mirrorPeriodStatus]', err);
  }
}

export interface YtdTotals { gross: number; taxableGross: number; deductions: number; net: number; tds: number }

/**
 * Year-to-date figures per employee from LOCKED / PUBLISHED runs only, for periods fyStartPeriod..uptoPeriod
 * (inclusive), excluding `excludeRunId`. A draft, a half-reviewed run, or a deleted run is not income that was
 * paid, so it must never feed the TDS projection or a payslip's YTD box.
 * One query pair for the whole workspace batch (no per-employee round trips).
 */
export async function loadYtdByEmployee(
  workspaceId: any, employeeIds: any[], fyStartPeriod: string, uptoPeriod: string, excludeRunId?: any,
): Promise<{ byEmployee: Map<string, YtdTotals>; lockedRuns: { _id: any; period: string; runType: string }[] }> {
  const runFilter: Record<string, any> = {
    workspaceId, isDeleted: false, status: { $in: ['LOCKED', 'PUBLISHED'] },
    period: { $gte: fyStartPeriod, $lte: uptoPeriod },
  };
  if (excludeRunId) runFilter._id = { $ne: excludeRunId };
  const lockedRuns = (await PayrollRun.find(runFilter).select('_id period runType').lean()) as any[];
  const byEmployee = new Map<string, YtdTotals>();
  if (!lockedRuns.length || !employeeIds.length) return { byEmployee, lockedRuns };

  const rows = await PayrollEmployee.find({ workspaceId, payrollRunId: { $in: lockedRuns.map((r) => r._id) }, employeeId: { $in: employeeIds } })
    .select('employeeId grossEarnings taxableGross totalDeductions netPay deductions').lean();
  const acc = new Map<string, { g: number[]; t: number[]; d: number[]; n: number[]; tds: number[] }>();
  for (const r of rows as any[]) {
    const key = String(r.employeeId);
    const a = acc.get(key) || { g: [], t: [], d: [], n: [], tds: [] };
    a.g.push(r.grossEarnings || 0);
    a.t.push(r.taxableGross != null && r.taxableGross > 0 ? r.taxableGross : (r.grossEarnings || 0)); // legacy rows pre-date taxableGross
    a.d.push(r.totalDeductions || 0);
    a.n.push(r.netPay || 0);
    a.tds.push(sumMoney((r.deductions || []).filter((x: any) => x.code === 'TDS').map((x: any) => x.amount)));
    acc.set(key, a);
  }
  for (const [key, a] of acc) {
    byEmployee.set(key, { gross: sumMoney(a.g), taxableGross: sumMoney(a.t), deductions: sumMoney(a.d), net: sumMoney(a.n), tds: sumMoney(a.tds) });
  }
  return { byEmployee, lockedRuns };
}
