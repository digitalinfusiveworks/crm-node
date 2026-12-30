import PayrollEmployee from '../models/PayrollEmployee';
import PayrollRun from '../models/PayrollRun';
import Loan from '../models/Loan';
import LoanRepayment from '../models/LoanRepayment';
import { sumMoney } from '../utils/payrollMath';

/**
 * The Reports Hub (spec §10 — ~20 named report types) and Payroll Analytics
 * (spec §7/Phase 7). Every report here reads already-computed
 * PayrollEmployee/PayrollRun rows — none of them recalculate payroll, per
 * spec §25 "must not require duplicate payroll calculations" (the same
 * principle applied to the accounting export).
 */

export const REPORT_TYPES = [
  'payroll-register', 'salary-register', 'earnings', 'deductions', 'net-pay', 'employer-cost',
  'tax', 'pf', 'esi', 'professional-tax', 'tds', 'reimbursement', 'bonus', 'overtime', 'arrears',
  'loan-recovery', 'full-and-final', 'new-joiner', 'exit', 'variance', 'cost-center', 'department',
] as const;
export type ReportType = typeof REPORT_TYPES[number];

interface ReportFilter { workspaceId: any; period?: string; payrollRunId?: any; }

async function rowsForFilter(filter: ReportFilter) {
  const q: Record<string, any> = { workspaceId: filter.workspaceId };
  if (filter.period) q.period = filter.period;
  if (filter.payrollRunId) q.payrollRunId = filter.payrollRunId;
  return PayrollEmployee.find(q).lean();
}

function lineSum(rows: any[], field: 'earnings' | 'deductions' | 'employerContributions', code?: string) {
  return sumMoney(rows.flatMap((r) => (r[field] || []).filter((l: any) => !code || l.code === code).map((l: any) => l.amount)));
}

/** Payroll Register / Salary Register — one row per employee, the base table most other reports are a filtered/summed view of. */
function payrollRegister(rows: any[]) {
  return rows.map((r) => ({
    employeeId: r.employeeId, employeeCode: r.employeeCode, employeeName: r.employeeName, period: r.period,
    grossEarnings: r.grossEarnings, totalDeductions: r.totalDeductions, employerContribution: r.employerContribution, netPay: r.netPay,
    status: r.status,
  }));
}

export async function runReport(reportType: ReportType, filter: ReportFilter) {
  const rows = await rowsForFilter(filter);

  switch (reportType) {
    case 'payroll-register':
    case 'salary-register':
      return payrollRegister(rows);

    case 'earnings':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, lines: r.earnings, total: r.grossEarnings }));

    case 'deductions':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, lines: r.deductions, total: r.totalDeductions }));

    case 'net-pay':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, netPay: r.netPay }));

    case 'employer-cost':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, grossEarnings: r.grossEarnings, employerContribution: r.employerContribution, totalCost: sumMoney([r.grossEarnings, r.employerContribution]) }));

    case 'tax':
    case 'tds':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, tds: lineSum([r], 'deductions', 'TDS') })).filter((r) => r.tds > 0);

    case 'pf':
      return rows.map((r) => ({
        employeeId: r.employeeId, employeeName: r.employeeName,
        employeeContribution: sumMoney((r.deductions || []).filter((l: any) => l.code?.includes('PF')).map((l: any) => l.amount)),
        employerContribution: sumMoney((r.employerContributions || []).filter((l: any) => l.code?.includes('PF')).map((l: any) => l.amount)),
      }));

    case 'esi':
      return rows.map((r) => ({
        employeeId: r.employeeId, employeeName: r.employeeName,
        employeeContribution: sumMoney((r.deductions || []).filter((l: any) => l.code?.includes('ESI')).map((l: any) => l.amount)),
        employerContribution: sumMoney((r.employerContributions || []).filter((l: any) => l.code?.includes('ESI')).map((l: any) => l.amount)),
      }));

    case 'professional-tax':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, amount: sumMoney((r.deductions || []).filter((l: any) => l.code?.includes('PT')).map((l: any) => l.amount)) })).filter((r) => r.amount > 0);

    case 'reimbursement':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, amount: r.inputs?.reimbursementAmount || 0 })).filter((r) => r.amount > 0);

    case 'bonus':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, amount: r.inputs?.bonusAmount || 0 })).filter((r) => r.amount > 0);

    case 'overtime':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, amount: r.inputs?.overtimeAmount || 0 })).filter((r) => r.amount > 0);

    case 'arrears':
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, amount: r.inputs?.arrearAmount || 0 })).filter((r) => r.amount > 0);

    case 'loan-recovery': {
      const repayments = await LoanRepayment.find(filter.payrollRunId ? { payrollRunId: filter.payrollRunId } : { workspaceId: filter.workspaceId }).populate('employeeId', 'name employeeCode').lean();
      return repayments.map((r: any) => ({ employeeId: r.employeeId?._id, employeeName: r.employeeId?.name, amount: r.amount, balanceAfter: r.balanceAfter, date: r.createdAt }));
    }

    case 'full-and-final':
      return rows.filter((r) => r.isExit).map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, netPay: r.netPay, proratedDays: r.proratedDays }));

    case 'new-joiner':
      return rows.filter((r) => r.isNewJoiner).map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, netPay: r.netPay, proratedDays: r.proratedDays }));

    case 'exit':
      return rows.filter((r) => r.isExit).map((r) => ({ employeeId: r.employeeId, employeeName: r.employeeName, netPay: r.netPay }));

    case 'variance': {
      if (!filter.payrollRunId) return [];
      const run = await PayrollRun.findOne({ _id: filter.payrollRunId, workspaceId: filter.workspaceId }).lean();
      if (!run?.previousRunId) return [];
      const prevRows = await PayrollEmployee.find({ workspaceId: filter.workspaceId, payrollRunId: run.previousRunId }).lean();
      const prevByEmployee = new Map(prevRows.map((r: any) => [String(r.employeeId), r.netPay]));
      return rows.map((r) => {
        const prev = prevByEmployee.get(String(r.employeeId));
        const variancePct = prev != null && prev !== 0 ? Math.round(((r.netPay - prev) / prev) * 1000) / 10 : null;
        return { employeeId: r.employeeId, employeeName: r.employeeName, previousNetPay: prev ?? null, currentNetPay: r.netPay, variancePct };
      }).filter((r) => r.variancePct != null && Math.abs(r.variancePct) > 20);
    }

    case 'cost-center':
    case 'department':
      // This codebase has no separate "cost center" concept on TeamMember —
      // only `department` (ref Department) — so "cost-center" is grouped by
      // department too, as the closest available proxy, rather than
      // returning an empty report. Department isn't tracked on
      // PayrollEmployee's frozen snapshot (only on TeamMember, which can
      // change after the run), so this groups by the CURRENT department.
      return groupByDepartment(rows);

    default:
      return [];
  }
}

async function groupByDepartment(rows: any[]) {
  const TeamMember = (await import('../models/TeamMember')).default;
  const employeeIds = rows.map((r) => r.employeeId);
  const members = await TeamMember.find({ _id: { $in: employeeIds } }).select('name department').populate('department', 'name').lean();
  const attrByEmployee = new Map(members.map((m: any) => [String(m._id), (m.department as any)?.name || 'Unassigned']));
  const grouped = new Map<string, { label: string; grossEarnings: number; netPay: number; count: number }>();
  for (const r of rows) {
    const label = attrByEmployee.get(String(r.employeeId)) || 'Unassigned';
    const g = grouped.get(label) || { label, grossEarnings: 0, netPay: 0, count: 0 };
    g.grossEarnings = sumMoney([g.grossEarnings, r.grossEarnings]);
    g.netPay = sumMoney([g.netPay, r.netPay]);
    g.count += 1;
    grouped.set(label, g);
  }
  return Array.from(grouped.values());
}

/** Headcount + cost trend across the workspace's regular runs (Phase 7 payroll analytics). */
export async function getPayrollAnalytics(workspaceId: any, limit = 12) {
  const runs = await PayrollRun.find({ workspaceId, isDeleted: false, runType: 'regular', status: { $in: ['LOCKED', 'PUBLISHED'] } })
    .sort({ period: -1 }).limit(limit).select('period totals').lean();
  return runs.reverse().map((r) => ({ period: r.period, ...r.totals }));
}
