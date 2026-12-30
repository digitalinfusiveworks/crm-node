import { sumMoney } from '../utils/payrollMath';
import { payslipNumberFor, YtdTotals } from './payrollHelpers';

/**
 * Year-to-date box for a payslip = everything from earlier LOCKED/PUBLISHED runs this FY + this run's row
 * (+ any opening balance entered for payroll that started mid-year). `taxYTD` is the real TDS deducted, not 0.
 */
export function ytdForPayslip(prior: YtdTotals | undefined, row: any, opening?: { gross?: number; tds?: number }) {
  const p: YtdTotals = prior || { gross: 0, taxableGross: 0, deductions: 0, net: 0, tds: 0 };
  const rowTds = sumMoney((row.deductions || []).filter((d: any) => d.code === 'TDS').map((d: any) => d.amount));
  return {
    grossYTD: sumMoney([p.gross, opening?.gross || 0, row.grossEarnings || 0]),
    deductionsYTD: sumMoney([p.deductions, row.totalDeductions || 0]),
    netYTD: sumMoney([p.net, row.netPay || 0]),
    taxYTD: sumMoney([p.tds, opening?.tds || 0, rowTds]),
  };
}

/** One Payslip document from a calculated PayrollEmployee row. Shared by Lock and bulk-generate so they can never drift apart. */
export function buildPayslipDoc(params: {
  run: { _id: any; period: string; runType: string; status?: string };
  row: any;
  employee?: any;
  ytd: ReturnType<typeof ytdForPayslip>;
  published?: boolean;
}) {
  const { run, row, employee, ytd, published } = params;
  return {
    workspaceId: row.workspaceId,
    payslipNumber: payslipNumberFor(run, row),
    payrollRunId: run._id, payrollEmployeeId: row._id, employeeId: row.employeeId,
    period: run.period, payslipType: run.runType === 'regular' ? 'regular' : run.runType,
    employeeSnapshot: {
      name: row.employeeName, employeeCode: row.employeeCode,
      designation: employee?.designation?.name, department: employee?.department?.name,
      joiningDate: employee?.joiningDate || null,
    },
    attendanceSummary: {
      workingDays: row.inputs?.workingDays, presentDays: row.inputs?.presentDays,
      paidLeaveDays: row.inputs?.paidLeaveDays, lopDays: row.inputs?.lopDays,
    },
    earnings: row.earnings, deductions: row.deductions, employerContributions: row.employerContributions,
    grossPay: row.grossEarnings, totalDeductions: row.totalDeductions, netPay: row.netPay,
    ytd,
    status: published ? 'PUBLISHED' : 'GENERATED',
    generatedAt: new Date(), publishedAt: published ? new Date() : null,
  };
}
