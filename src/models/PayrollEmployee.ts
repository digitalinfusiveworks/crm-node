import mongoose, { Document, Schema } from 'mongoose';

/**
 * One employee's calculated payroll result within a `PayrollRun` — the
 * "payroll employee snapshot" from spec §12.3. Every earning/deduction/
 * employer-contribution line is a resolved NUMBER here, computed once by
 * payrollCalculationEngine.ts and then frozen — re-reading this row never
 * re-derives numbers from live Attendance/Leave/EmployeeSalary state, which
 * is what makes a locked/published payroll run reproducible even if the
 * employee's live salary or attendance later changes (spec §12.2).
 */

export interface IPayrollLineItem {
  componentId?: mongoose.Types.ObjectId | null; // null for a variable input line (overtime/bonus/arrears/reimbursement/loan EMI) that has no SalaryComponent record — `code` is the stable identifier in that case
  code: string;
  name: string;
  amount: number;
  isProRated: boolean;
  isTaxable?: boolean; // false for non-taxable lines (reimbursements, non-taxable components) — excluded from the TDS income base
}

const PayrollLineItemSchema = new Schema<IPayrollLineItem>(
  {
    componentId: { type: Schema.Types.ObjectId, ref: 'SalaryComponent', default: null },
    code: { type: String, required: true },
    name: { type: String, required: true },
    amount: { type: Number, required: true },
    isProRated: { type: Boolean, default: false },
    isTaxable: { type: Boolean, default: true },
  },
  { _id: false }
);

export interface IPayrollException {
  code: string;    // e.g. "MISSING_SALARY_STRUCTURE", "NEGATIVE_NET_PAY" — see payrollCalculationEngine EXCEPTION_CODES
  message: string;
  severity: 'warning' | 'blocking';
  resolvedAt?: Date | null;
  resolutionNote?: string;
}

const PayrollExceptionSchema = new Schema<IPayrollException>(
  {
    code: { type: String, required: true },
    message: { type: String, required: true },
    severity: { type: String, enum: ['warning', 'blocking'], required: true },
    resolvedAt: { type: Date, default: null },
    resolutionNote: { type: String, trim: true },
  },
  { _id: false }
);

export interface IPayrollInputsSnapshot {
  workingDays: number;
  presentDays: number;
  paidLeaveDays: number;
  lopDays: number;       // loss-of-pay days — unpaid leave + unapproved absence beyond policy
  overtimeHours: number;
  overtimeAmount: number;
  bonusAmount: number;
  reimbursementAmount: number;
  loanDeductionAmount: number;
  arrearAmount: number;
  adjustmentAmount: number; // net signed total of PayrollAdjustment records applied in this run
  tdsAmount: number; // Phase 6 — projected monthly TDS (see services/taxProjectionService.ts)
  leaveEncashmentDays: number; // Phase 7 — full_and_final runs only
  leaveEncashmentAmount: number; // Phase 7 — full_and_final runs only
  // What this row consumed, so Lock marks EXACTLY these as used (nothing created after Calculate is lost):
  reimbursementExpenseIds: mongoose.Types.ObjectId[];
  adjustmentIds: mongoose.Types.ObjectId[];
  loanAllocations: { loanId: mongoose.Types.ObjectId; amount: number }[];
  offDayWorked: number; // days worked on a weekly-off / holiday — shown for review, NOT counted as paid days
}

const PayrollInputsSnapshotSchema = new Schema<IPayrollInputsSnapshot>(
  {
    workingDays: { type: Number, default: 0 },
    presentDays: { type: Number, default: 0 },
    paidLeaveDays: { type: Number, default: 0 },
    lopDays: { type: Number, default: 0 },
    overtimeHours: { type: Number, default: 0 },
    overtimeAmount: { type: Number, default: 0 },
    bonusAmount: { type: Number, default: 0 },
    reimbursementAmount: { type: Number, default: 0 },
    loanDeductionAmount: { type: Number, default: 0 },
    arrearAmount: { type: Number, default: 0 },
    adjustmentAmount: { type: Number, default: 0 },
    tdsAmount: { type: Number, default: 0 },
    leaveEncashmentDays: { type: Number, default: 0 },
    leaveEncashmentAmount: { type: Number, default: 0 },
    reimbursementExpenseIds: { type: [Schema.Types.ObjectId], default: [] },
    adjustmentIds: { type: [Schema.Types.ObjectId], default: [] },
    loanAllocations: { type: [new Schema({ loanId: Schema.Types.ObjectId, amount: Number }, { _id: false })], default: [] },
    offDayWorked: { type: Number, default: 0 },
  },
  { _id: false }
);

export const PAYROLL_EMPLOYEE_STATUSES = ['CALCULATED', 'EXCEPTION', 'VALIDATED', 'ADJUSTED'] as const;
export type PayrollEmployeeStatus = typeof PAYROLL_EMPLOYEE_STATUSES[number];

export interface IPayrollEmployee extends Document {
  workspaceId: mongoose.Types.ObjectId;
  payrollRunId: mongoose.Types.ObjectId;
  period: string;

  employeeId: mongoose.Types.ObjectId; // ref TeamMember
  employeeCode?: string;               // denormalized snapshot for CSV export / fast display
  employeeName: string;                // denormalized snapshot — a departed/renamed employee still reads correctly on old runs
  employeeSalaryId: mongoose.Types.ObjectId;
  salaryStructureId: mongoose.Types.ObjectId;

  isNewJoiner: boolean;
  isExit: boolean;
  proratedDays?: number | null; // set when new-joiner/exit proration applied, else null (full month)

  inputs: IPayrollInputsSnapshot;

  earnings: IPayrollLineItem[];
  deductions: IPayrollLineItem[];
  employerContributions: IPayrollLineItem[];

  grossEarnings: number;
  taxableGross: number; // grossEarnings minus non-taxable lines — the figure TDS projection uses
  totalDeductions: number;
  employerContribution: number;
  netPay: number;

  status: PayrollEmployeeStatus;
  exceptions: IPayrollException[];

  calculationVersion: number;
}

const PayrollEmployeeSchema = new Schema<IPayrollEmployee>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', required: true },
    period: { type: String, required: true },

    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    employeeCode: { type: String },
    employeeName: { type: String, required: true },
employeeSalaryId: { type: Schema.Types.ObjectId, ref: 'EmployeeSalary', default: null },
salaryStructureId: { type: Schema.Types.ObjectId, ref: 'SalaryStructure', default: null },

    isNewJoiner: { type: Boolean, default: false },
    isExit: { type: Boolean, default: false },
    proratedDays: { type: Number, default: null },

    inputs: { type: PayrollInputsSnapshotSchema, default: () => ({}) },

    earnings:               { type: [PayrollLineItemSchema], default: [] },
    deductions:             { type: [PayrollLineItemSchema], default: [] },
    employerContributions:  { type: [PayrollLineItemSchema], default: [] },

    grossEarnings:  { type: Number, default: 0 },
    taxableGross:   { type: Number, default: 0 },
    totalDeductions: { type: Number, default: 0 },
    employerContribution: { type: Number, default: 0 },
    netPay: { type: Number, default: 0 },

    status: { type: String, enum: PAYROLL_EMPLOYEE_STATUSES, default: 'CALCULATED' },
    exceptions: { type: [PayrollExceptionSchema], default: [] },

    calculationVersion: { type: Number, default: 1 },
  },
  { timestamps: true }
);

PayrollEmployeeSchema.index({ workspaceId: 1, payrollRunId: 1, employeeId: 1 }, { unique: true });
PayrollEmployeeSchema.index({ workspaceId: 1, payrollRunId: 1, status: 1 });
PayrollEmployeeSchema.index({ workspaceId: 1, employeeId: 1, period: -1 });

export default mongoose.model<IPayrollEmployee>('PayrollEmployee', PayrollEmployeeSchema);
