import mongoose, { Document, Schema } from 'mongoose';

/**
 * A specific payroll processing execution against a period (spec §11.1,
 * §17 state machine). Holds workspace-level totals and the maker-checker
 * approval trail; per-employee results live on `PayrollEmployee` rows
 * keyed by `payrollRunId` (kept as a separate collection rather than an
 * embedded array — a run for a few thousand employees would blow past
 * MongoDB's 16MB document limit if embedded, same reasoning as Task vs
 * Project in this codebase).
 *
 * `calculationVersion` + `status` together are the idempotency guard
 * (spec §16): `calculate()` always fully replaces this run's
 * PayrollEmployee rows in one pass rather than incrementally adding to
 * them, and bumps `calculationVersion` — so re-running calculate can never
 * double earnings/deductions.
 */

export const PAYROLL_RUN_STATUSES = [
  'DRAFT', 'CALCULATED', 'UNDER_REVIEW', 'APPROVED', 'LOCKED', 'PUBLISHED',
] as const;
export type PayrollRunStatus = typeof PAYROLL_RUN_STATUSES[number];

export const PAYROLL_RUN_TYPES = ['regular', 'off_cycle', 'full_and_final'] as const;
export type PayrollRunType = typeof PAYROLL_RUN_TYPES[number];

export interface IPayrollApprovalEntry {
  action: 'SUBMITTED_FOR_REVIEW' | 'APPROVED' | 'REJECTED' | 'LOCKED' | 'UNLOCKED' | 'REOPENED';
  at: Date;
  actorId: mongoose.Types.ObjectId;
  actorModel: 'User' | 'TeamMember';
  actorName: string;
  role?: string;
  payrollVersion: number; // calculationVersion at the time of this action
  comments?: string;
}

const PayrollApprovalEntrySchema = new Schema<IPayrollApprovalEntry>(
  {
    action: { type: String, enum: ['SUBMITTED_FOR_REVIEW', 'APPROVED', 'REJECTED', 'LOCKED', 'UNLOCKED', 'REOPENED'], required: true },
    at: { type: Date, default: () => new Date() },
    actorId:    { type: Schema.Types.ObjectId, refPath: 'approvals.actorModel', required: true },
    actorModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    actorName:  { type: String, required: true },
    role: { type: String },
    payrollVersion: { type: Number, required: true },
    comments: { type: String, trim: true },
  },
  { _id: false }
);

/** Variable pay typed in for one employee on one run (overtime / bonus / arrears). Persisted so Recalculate never loses it. */
export interface IPayrollManualInput {
  employeeId: mongoose.Types.ObjectId;
  overtimeAmount: number;
  bonusAmount: number;
  arrearAmount: number;
  note?: string;
}
const PayrollManualInputSchema = new Schema<IPayrollManualInput>(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    overtimeAmount: { type: Number, default: 0, min: 0 },
    bonusAmount: { type: Number, default: 0, min: 0 },
    arrearAmount: { type: Number, default: 0, min: 0 },
    note: { type: String, trim: true },
  },
  { _id: false }
);

/** An employee deliberately left out of THIS run (salary on hold, not yet ready, paid separately...). */
export interface IPayrollExclusion {
  employeeId: mongoose.Types.ObjectId;
  reason?: string;
  at: Date;
  byId?: mongoose.Types.ObjectId;
  byName?: string;
}
const PayrollExclusionSchema = new Schema<IPayrollExclusion>(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    reason: { type: String, trim: true },
    at: { type: Date, default: () => new Date() },
    byId: { type: Schema.Types.ObjectId },
    byName: { type: String },
  },
  { _id: false }
);

export const PAYROLL_PAYMENT_STATUSES = ['UNPAID', 'PARTIALLY_PAID', 'PAID'] as const;
export type PayrollPaymentStatus = typeof PAYROLL_PAYMENT_STATUSES[number];

export interface IPayrollRunTotals {
  employeeCount: number;
  grossPayroll: number;
  netPayroll: number;
  employerCost: number;
  totalDeductions: number;
  exceptionCount: number;
}

const PayrollRunTotalsSchema = new Schema<IPayrollRunTotals>(
  {
    employeeCount:   { type: Number, default: 0 },
    grossPayroll:    { type: Number, default: 0 },
    netPayroll:      { type: Number, default: 0 },
    employerCost:    { type: Number, default: 0 },
    totalDeductions: { type: Number, default: 0 },
    exceptionCount:  { type: Number, default: 0 },
  },
  { _id: false }
);

/**
 * Phase 7 — populated only for a dedicated `full_and_final` run, by the
 * settlement flow at creation time (spec §7's off-cycle/F&F handling).
 * `leaveEncashmentAmount`/`loanRecoveryAmount` are snapshotted here for
 * display even though the actual earning/deduction lines that carry them
 * live on the PayrollEmployee row, same "frozen snapshot" reasoning as the
 * rest of this module.
 */
export interface IPayrollRunSettlement {
  lastWorkingDate: Date;
  leaveEncashmentDays: number;
  leaveEncashmentAmount: number;
  loanRecoveryAmount: number;
}

const PayrollRunSettlementSchema = new Schema<IPayrollRunSettlement>(
  {
    lastWorkingDate: { type: Date, required: true },
    leaveEncashmentDays: { type: Number, default: 0 },
    leaveEncashmentAmount: { type: Number, default: 0 },
    loanRecoveryAmount: { type: Number, default: 0 },
  },
  { _id: false }
);

export interface IPayrollRun extends Document {
  workspaceId: mongoose.Types.ObjectId;

  period: string; // "YYYY-MM"
  payrollPeriodId?: mongoose.Types.ObjectId | null;
  payrollGroupId?: mongoose.Types.ObjectId | null;
  runType: PayrollRunType;
  // Phase 7 — an explicit employee subset for a dedicated off-cycle/F&F run
  // (e.g. "bonus run for these 5 people", "exit settlement for this one
  // employee"). null/empty means "every eligible employee", the Phase 1-5
  // regular-run behavior, unchanged.
  selectedEmployeeIds?: mongoose.Types.ObjectId[];
  settlement?: IPayrollRunSettlement | null;

  status: PayrollRunStatus;
  calculationVersion: number;
  idempotencyKey?: string | null; // client-supplied, unique per workspace when provided — guards a double-submit "calculate" click

  calculatedAt?: Date | null;
  submittedForReviewAt?: Date | null;
  approvedAt?: Date | null;
  lockedAt?: Date | null;
  publishedAt?: Date | null;

  approvals: IPayrollApprovalEntry[];

  preparedBy: mongoose.Types.ObjectId;
  preparedByModel: 'User' | 'TeamMember';

  totals: IPayrollRunTotals;
  previousRunId?: mongoose.Types.ObjectId | null; // for the comparison UI (spec §7)

  notes?: string;

  // Variable pay + exclusions captured BEFORE calculation, stored on the run so recalculation is repeatable.
  manualInputs: IPayrollManualInput[];
  exclusions: IPayrollExclusion[];
  // true when inputs/exclusions were edited after the last calculation — the run must be recalculated before review.
  inputsChangedAfterCalculation: boolean;
  calculating?: boolean; // in-flight guard against a double-clicked Calculate

  // Money-out tracking after Lock (bank reconciliation or "mark as paid").
  paymentStatus: PayrollPaymentStatus;
  paidAt?: Date | null;
  paymentReference?: string;
  paymentNote?: string;

  isDeleted: boolean;
}

const PayrollRunSchema = new Schema<IPayrollRun>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    period: { type: String, required: true },
    payrollPeriodId: { type: Schema.Types.ObjectId, ref: 'PayrollPeriod', default: null },
    payrollGroupId:  { type: Schema.Types.ObjectId, ref: 'PayrollGroup', default: null },
    runType: { type: String, enum: PAYROLL_RUN_TYPES, default: 'regular' },
    selectedEmployeeIds: { type: [Schema.Types.ObjectId], ref: 'TeamMember', default: undefined },
    settlement: { type: PayrollRunSettlementSchema, default: null },

    status: { type: String, enum: PAYROLL_RUN_STATUSES, default: 'DRAFT' },
    calculationVersion: { type: Number, default: 0 },
    idempotencyKey: { type: String, default: null },

    calculatedAt: { type: Date, default: null },
    submittedForReviewAt: { type: Date, default: null },
    approvedAt: { type: Date, default: null },
    lockedAt: { type: Date, default: null },
    publishedAt: { type: Date, default: null },

    approvals: { type: [PayrollApprovalEntrySchema], default: [] },

    preparedBy:      { type: Schema.Types.ObjectId, refPath: 'preparedByModel', required: true },
    preparedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    totals: { type: PayrollRunTotalsSchema, default: () => ({}) },
    previousRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', default: null },

    notes: { type: String, trim: true },

    manualInputs: { type: [PayrollManualInputSchema], default: [] },
    exclusions: { type: [PayrollExclusionSchema], default: [] },
    inputsChangedAfterCalculation: { type: Boolean, default: false },
    calculating: { type: Boolean, default: false },

    paymentStatus: { type: String, enum: PAYROLL_PAYMENT_STATUSES, default: 'UNPAID' },
    paidAt: { type: Date, default: null },
    paymentReference: { type: String, trim: true },
    paymentNote: { type: String, trim: true },

    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// One regular run per (workspace, period, group) at a time — off-cycle/F&F
// runs are exempt (a workspace can have several off-cycle runs in one period).
PayrollRunSchema.index(
  { workspaceId: 1, period: 1, payrollGroupId: 1, runType: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false, runType: 'regular' } }
);
PayrollRunSchema.index({ workspaceId: 1, isDeleted: 1, createdAt: -1 });
PayrollRunSchema.index(
  { workspaceId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

export default mongoose.model<IPayrollRun>('PayrollRun', PayrollRunSchema);
