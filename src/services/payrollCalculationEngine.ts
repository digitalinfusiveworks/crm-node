import { sumMoney, prorate, applyRounding, RoundingRule } from '../utils/payrollMath';

/**
 * Pure, deterministic payroll calculation for ONE employee for ONE period
 * (spec §16). No DB access here — the controller resolves attendance,
 * leave, loan and reimbursement inputs (which need Mongo) and passes
 * already-summed numbers in; this file only turns "employee salary
 * components + how many days were paid" into a resolved payslip line set.
 *
 * Calling `calculateEmployeePayroll` twice with the same input always
 * produces the same output (idempotent) — the caller (payrollRuns
 * controller) is responsible for REPLACING, not accumulating, a run's
 * PayrollEmployee rows on every calculate/recalculate.
 */

export interface EngineComponentRef {
  componentId: string;
  code: string;
  name: string;
  category: 'earning' | 'deduction' | 'employer_contribution';
  amount: number;   // resolved full-period amount, from EmployeeSalary.components snapshot
  isProRata: boolean;
  isActive: boolean; // false if the underlying SalaryComponent was deactivated/deleted since assignment
  isTaxable?: boolean; // from the SalaryComponent; default true
}

export interface CalculateEmployeePayrollInput {
  components: EngineComponentRef[];

  /** Working days in the whole period for THIS employee (their own shift's weekly offs + holidays excluded). The salary denominator. */
  workingDays: number;
  /** Days to credit as paid (attendance + approved paid leave + earned-leave cover, capped per day, only on working days). Preferred over present+leave. */
  paidDays?: number;
  presentDays: number;
  paidLeaveDays: number;

  isNewJoiner: boolean;
  isExit: boolean;
  proratedDays?: number | null; // working days the employee was actually employed in the period (new joiner / exit); null = full period
  /** Skip the structure's fixed components + loan EMI: used for off-cycle runs, and for a Full & Final whose month was already paid by a locked regular run. */
  skipFixedPay?: boolean;

  overtimeAmount?: number;
  bonusAmount?: number;
  arrearAmount?: number;
  reimbursementAmount?: number;
  loanDeductionAmount?: number;
  adjustmentAmount?: number; // net signed total of pending PayrollAdjustment records for this employee (positive adds to net pay, negative reduces it)
  tdsAmount?: number; // projected monthly TDS from services/taxProjectionService.ts (Phase 6) — always a deduction, never negative
  leaveEncashmentAmount?: number; // Phase 7 — unused earned-leave payout, full_and_final runs only

  hasBankInfo: boolean;
  hasSalaryAssigned: boolean; // false short-circuits to a MISSING_SALARY_STRUCTURE exception with zeroed pay
  previousNetPay?: number | null; // for the high-variance check; null/undefined skips the check
  runType: 'regular' | 'off_cycle' | 'full_and_final';

  roundingRule: RoundingRule;
  decimalPlaces: number;
}

export interface EngineLineItem {
  componentId: string | null; // null for a variable input line (overtime/bonus/arrears/reimbursement/loan EMI) with no SalaryComponent record
  code: string;
  name: string;
  amount: number;
  isProRated: boolean;
  isTaxable?: boolean;
}

export interface EngineException {
  code: string;
  message: string;
  severity: 'warning' | 'blocking';
}

export interface CalculateEmployeePayrollResult {
  earnings: EngineLineItem[];
  deductions: EngineLineItem[];
  employerContributions: EngineLineItem[];
  grossEarnings: number;
  taxableGross: number;
  totalDeductions: number;
  employerContribution: number;
  netPay: number;
  status: 'CALCULATED' | 'EXCEPTION';
  exceptions: EngineException[];
  lopDays: number;
}

export const EXCEPTION_CODES = {
  MISSING_SALARY_STRUCTURE: 'MISSING_SALARY_STRUCTURE',
  MISSING_BANK_INFO: 'MISSING_BANK_INFO',
  NEGATIVE_NET_PAY: 'NEGATIVE_NET_PAY',
  INVALID_PAYROLL_COMPONENT: 'INVALID_PAYROLL_COMPONENT',
  UNUSUALLY_HIGH_VARIANCE: 'UNUSUALLY_HIGH_VARIANCE',
  MISSING_ATTENDANCE: 'MISSING_ATTENDANCE',
  UNEXPECTED_DEDUCTION: 'UNEXPECTED_DEDUCTION',
  NEW_JOINER_WITHOUT_PAYROLL_SETUP: 'NEW_JOINER_WITHOUT_PAYROLL_SETUP',
  EXITED_EMPLOYEE_IN_REGULAR_PAYROLL: 'EXITED_EMPLOYEE_IN_REGULAR_PAYROLL',
  NOTHING_TO_PAY: 'NOTHING_TO_PAY',
  ATTENDANCE_NEEDS_REVIEW: 'ATTENDANCE_NEEDS_REVIEW',
} as const;

const VARIANCE_WARNING_THRESHOLD = 0.5; // 50% swing vs previous run's net pay
const DEDUCTION_TO_GROSS_WARNING_RATIO = 0.8;

export function calculateEmployeePayroll(input: CalculateEmployeePayrollInput): CalculateEmployeePayrollResult {
  const exceptions: EngineException[] = [];

  const isOffCycle = input.runType === 'off_cycle';

  // An off-cycle run pays only what was typed in for it (bonus, overtime, arrears...), so it doesn't need a salary.
  if (!input.hasSalaryAssigned && !isOffCycle) {
    exceptions.push({
      code: EXCEPTION_CODES.MISSING_SALARY_STRUCTURE,
      message: 'No salary is in force for this employee in this period. Assign a salary, or exclude them from this run.',
      severity: 'blocking',
    });
    return {
      earnings: [], deductions: [], employerContributions: [],
      grossEarnings: 0, taxableGross: 0, totalDeductions: 0, employerContribution: 0, netPay: 0,
      status: 'EXCEPTION', exceptions, lopDays: input.workingDays,
    };
  }

  // PRORATION. The salary denominator is ALWAYS the full period's working days. What varies is how many of
  // them are credited:  paidDays = min(days employed, days credited).
  //   - a full-month employee who attended 13 of 26 days  -> 13/26 of salary
  //   - a joiner employed for 13 of 26 working days who attended all 13 -> 13/26 of salary (NOT 13/13)
  // lopDays = days the person WAS employed but not credited (days before joining / after leaving are not LOP).
  const workingDays = Math.max(0, input.workingDays);
  const employedDays = Math.min(input.proratedDays ?? workingDays, workingDays);
  const credited = input.paidDays ?? ((input.presentDays || 0) + (input.paidLeaveDays || 0));
  const paidDays = Math.max(0, Math.min(employedDays, credited));
  const lopDays = Math.max(0, employedDays - paidDays);
  // Nothing fixed is payable when told to skip, or when the person wasn't employed on any working day of the period.
  const skipFixed = !!input.skipFixedPay || isOffCycle || employedDays === 0;

  const earnings: EngineLineItem[] = [];
  const deductions: EngineLineItem[] = [];
  const employerContributions: EngineLineItem[] = [];

  for (const comp of (skipFixed ? [] : input.components)) {
    if (!comp.isActive) {
      exceptions.push({
        code: EXCEPTION_CODES.INVALID_PAYROLL_COMPONENT,
        message: `Component "${comp.name}" is no longer active and was excluded from this calculation.`,
        severity: 'warning',
      });
      continue;
    }

    const resolvedAmount = comp.isProRata && workingDays > 0
      ? prorate(comp.amount, paidDays, workingDays)
      : comp.amount;

    const line: EngineLineItem = {
      componentId: comp.componentId,
      code: comp.code,
      name: comp.name,
      amount: applyRounding(resolvedAmount, input.roundingRule, input.decimalPlaces),
      isProRated: comp.isProRata && workingDays > 0 && paidDays !== workingDays,
      isTaxable: comp.category === 'earning' ? comp.isTaxable !== false : undefined,
    };

    if (comp.category === 'earning') earnings.push(line);
    else if (comp.category === 'deduction') deductions.push(line);
    else employerContributions.push(line);
  }

  // Variable inputs that ride alongside the structure's fixed components.
  if (input.overtimeAmount) earnings.push(variableLine('OVERTIME', 'Overtime', input.overtimeAmount, input.roundingRule, input.decimalPlaces));
  if (input.bonusAmount) earnings.push(variableLine('BONUS', 'Bonus / Incentive', input.bonusAmount, input.roundingRule, input.decimalPlaces));
  if (input.arrearAmount) earnings.push(variableLine('ARREARS', 'Arrears', input.arrearAmount, input.roundingRule, input.decimalPlaces));
  // Reimbursements repay money the employee spent: shown as an earning so net pay is right, but NOT taxable income.
  if (input.reimbursementAmount) earnings.push({ ...variableLine('REIMBURSEMENT', 'Reimbursements', input.reimbursementAmount, input.roundingRule, input.decimalPlaces), isTaxable: false });
  if (input.loanDeductionAmount) deductions.push(variableLine('LOAN_EMI', 'Loan / Advance EMI', input.loanDeductionAmount, input.roundingRule, input.decimalPlaces));
  if (input.adjustmentAmount) {
    if (input.adjustmentAmount > 0) earnings.push(variableLine('ADJUSTMENT', 'Payroll Adjustment', input.adjustmentAmount, input.roundingRule, input.decimalPlaces));
    else deductions.push(variableLine('ADJUSTMENT', 'Payroll Adjustment', Math.abs(input.adjustmentAmount), input.roundingRule, input.decimalPlaces));
  }
  if (input.tdsAmount) deductions.push(variableLine('TDS', 'Income Tax (TDS)', input.tdsAmount, input.roundingRule, input.decimalPlaces));
  if (input.leaveEncashmentAmount) earnings.push(variableLine('LEAVE_ENCASHMENT', 'Leave Encashment', input.leaveEncashmentAmount, input.roundingRule, input.decimalPlaces));

  const grossEarnings = sumMoney(earnings.map((e) => e.amount));
  const taxableGross = sumMoney(earnings.filter((e) => e.isTaxable !== false).map((e) => e.amount));
  const totalDeductions = sumMoney(deductions.map((d) => d.amount));
  const employerContribution = sumMoney(employerContributions.map((c) => c.amount));
  const netPay = applyRounding(grossEarnings - totalDeductions, input.roundingRule, input.decimalPlaces);

  if (!input.hasBankInfo) {
    exceptions.push({ code: EXCEPTION_CODES.MISSING_BANK_INFO, message: 'No bank account information on file.', severity: 'warning' });
  }
  if (netPay < 0) {
    exceptions.push({ code: EXCEPTION_CODES.NEGATIVE_NET_PAY, message: `Net pay is negative (${netPay}).`, severity: 'blocking' });
  }
  if (grossEarnings > 0 && totalDeductions / grossEarnings > DEDUCTION_TO_GROSS_WARNING_RATIO) {
    exceptions.push({ code: EXCEPTION_CODES.UNEXPECTED_DEDUCTION, message: 'Total deductions exceed 80% of gross earnings.', severity: 'warning' });
  }
  if (!skipFixed && !input.isNewJoiner && employedDays > 0 && paidDays === 0) {
    exceptions.push({ code: EXCEPTION_CODES.MISSING_ATTENDANCE, message: 'No attendance or approved leave found for this period.', severity: 'warning' });
  }
  if (earnings.length === 0 && deductions.length === 0 && (skipFixed || employedDays === 0)) {
    exceptions.push({
      code: EXCEPTION_CODES.NOTHING_TO_PAY,
      message: isOffCycle
        ? 'Nothing to pay on this off-cycle run for this employee — enter bonus / overtime / arrears, or exclude them.'
        : 'Nothing is payable for this employee in this run.',
      severity: 'warning',
    });
  }
  if (!skipFixed && input.previousNetPay != null && input.previousNetPay > 0) {
    const variance = Math.abs(netPay - input.previousNetPay) / input.previousNetPay;
    if (variance > VARIANCE_WARNING_THRESHOLD) {
      exceptions.push({
        code: EXCEPTION_CODES.UNUSUALLY_HIGH_VARIANCE,
        message: `Net pay changed ${(variance * 100).toFixed(0)}% versus the previous payroll run.`,
        severity: 'warning',
      });
    }
  }
  if (input.isExit && input.runType === 'regular') {
    exceptions.push({
      code: EXCEPTION_CODES.EXITED_EMPLOYEE_IN_REGULAR_PAYROLL,
      message: 'This employee has exited and should be processed through a Full & Final run instead.',
      severity: 'warning',
    });
  }

  const hasBlocking = exceptions.some((e) => e.severity === 'blocking');

  return {
    earnings, deductions, employerContributions,
    grossEarnings, taxableGross, totalDeductions, employerContribution, netPay,
    status: hasBlocking ? 'EXCEPTION' : 'CALCULATED',
    exceptions,
    lopDays,
  };
}

function variableLine(code: string, name: string, amount: number, rule: RoundingRule, decimalPlaces: number): EngineLineItem {
  return { componentId: null, code, name, amount: applyRounding(amount, rule, decimalPlaces), isProRated: false };
}
