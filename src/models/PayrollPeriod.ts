import mongoose, { Document, Schema } from 'mongoose';

/**
 * A payroll calendar entry (spec §2.1/§3.3 "Payroll Calendar") — one row
 * per processing period (month, for the India-first monthly cycle). This is
 * distinct from `PayrollRun`: a Period is the scheduled window (dates,
 * cut-off), a Run is the actual processing execution against it. Keeping
 * them separate lets a period exist (and be edited/planned) before any run
 * is created against it, and supports re-running (a failed/off-cycle run
 * against the same period) without mutating the calendar entry.
 */

export const PAYROLL_PERIOD_STATUSES = [
  'draft', 'calculated', 'under_review', 'approved', 'locked', 'published',
] as const;
export type PayrollPeriodStatus = typeof PAYROLL_PERIOD_STATUSES[number];

export interface IPayrollPeriod extends Document {
  workspaceId: mongoose.Types.ObjectId;
  period: string; // "YYYY-MM" for monthly; kept as a string so weekly/custom cycles can use "YYYY-Www" etc later
  label: string;  // human label e.g. "September 2026"

  payrollGroupId?: mongoose.Types.ObjectId | null; // null = whole workspace

  processingStart: Date;
  processingEnd: Date;
  inputCutOffDate: Date;
  approvalDate?: Date | null;
  payDate: Date;

  status: PayrollPeriodStatus; // denormalized mirror of the latest PayrollRun's status against this period

  isDeleted: boolean;
}

const PayrollPeriodSchema = new Schema<IPayrollPeriod>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    period:      { type: String, required: true, trim: true },
    label:       { type: String, required: true, trim: true },

    payrollGroupId: { type: Schema.Types.ObjectId, ref: 'PayrollGroup', default: null },

    processingStart:  { type: Date, required: true },
    processingEnd:    { type: Date, required: true },
    inputCutOffDate:  { type: Date, required: true },
    approvalDate:     { type: Date, default: null },
    payDate:          { type: Date, required: true },

    status: { type: String, enum: PAYROLL_PERIOD_STATUSES, default: 'draft' },

    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

PayrollPeriodSchema.index(
  { workspaceId: 1, period: 1, payrollGroupId: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
PayrollPeriodSchema.index({ workspaceId: 1, processingStart: -1 });

export default mongoose.model<IPayrollPeriod>('PayrollPeriod', PayrollPeriodSchema);
