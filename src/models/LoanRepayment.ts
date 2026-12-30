import mongoose, { Document, Schema } from 'mongoose';

// One row per EMI actually recovered through a payroll run — the audit
// trail behind Loan.outstandingBalance, so "why is the balance X" is always
// answerable without recomputing from scratch.

export interface ILoanRepayment extends Document {
  workspaceId: mongoose.Types.ObjectId;
  loanId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  payrollRunId?: mongoose.Types.ObjectId | null;
  amount: number;
  date: Date;
  balanceAfter: number;
}

const LoanRepaymentSchema = new Schema<ILoanRepayment>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    loanId: { type: Schema.Types.ObjectId, ref: 'Loan', required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', default: null },
    amount: { type: Number, required: true, min: 0 },
    date: { type: Date, default: () => new Date() },
    balanceAfter: { type: Number, required: true, min: 0 },
  },
  { timestamps: true }
);

LoanRepaymentSchema.index({ workspaceId: 1, loanId: 1, date: -1 });
// A loan can only be deducted once per payroll run — the idempotency guard for the calc engine.
LoanRepaymentSchema.index(
  { loanId: 1, payrollRunId: 1 },
  { unique: true, partialFilterExpression: { payrollRunId: { $type: 'objectId' } } }
);

export default mongoose.model<ILoanRepayment>('LoanRepayment', LoanRepaymentSchema);
