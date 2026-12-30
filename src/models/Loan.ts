import mongoose, { Document, Schema } from 'mongoose';

/**
 * Employee loan/advance master (spec §4.6, §11). New module — nothing like
 * this existed in the backend before Payroll. Deliberately minimal: a
 * loan/advance with a flat EMI recovered against payroll every period
 * until `outstandingBalance` reaches 0. No amortization schedule, no
 * interest compounding — `interestRatePercent` is stored for display only
 * in this pass (flagged TBD in the handover doc as project-convention-
 * dependent finance logic).
 */

export const LOAN_TYPES = ['loan', 'advance'] as const;
export type LoanType = typeof LOAN_TYPES[number];

export const LOAN_STATUSES = ['active', 'closed', 'cancelled'] as const;
export type LoanStatus = typeof LOAN_STATUSES[number];

export interface ILoan extends Document {
  workspaceId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;

  type: LoanType;
  principal: number;
  interestRatePercent: number;
  emiAmount: number;
  startDate: Date;
  endDate?: Date | null;

  outstandingBalance: number;
  status: LoanStatus;

  reason?: string;
  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const LoanSchema = new Schema<ILoan>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId:  { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },

    type: { type: String, enum: LOAN_TYPES, required: true },
    principal: { type: Number, required: true, min: 0 },
    interestRatePercent: { type: Number, default: 0, min: 0 },
    emiAmount: { type: Number, required: true, min: 0 },
    startDate: { type: Date, required: true },
    endDate: { type: Date, default: null },

    outstandingBalance: { type: Number, required: true, min: 0 },
    status: { type: String, enum: LOAN_STATUSES, default: 'active' },

    reason: { type: String, trim: true },
    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

LoanSchema.index({ workspaceId: 1, employeeId: 1, status: 1 });

export default mongoose.model<ILoan>('Loan', LoanSchema);
