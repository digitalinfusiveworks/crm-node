import mongoose, { Document, Schema } from 'mongoose';

/**
 * A bank payment batch generated against a LOCKED/PUBLISHED payroll run
 * (spec §25). No real bank integration is wired here — the source spec and
 * this workspace's stack don't name a bank provider (§30 "Bank payment
 * provider... TBD / project convention required") — so this produces a
 * generic downloadable CSV (employee/account/IFSC/net pay/reference) that
 * an admin uploads into whichever bank portal they actually use, with a
 * `lines[].status` reconciliation step (spec §25 "Payment Status →
 * Reconciliation") for marking each line paid/failed after the fact.
 */

export const BANK_PAYMENT_LINE_STATUSES = ['pending', 'paid', 'failed'] as const;
export type BankPaymentLineStatus = typeof BANK_PAYMENT_LINE_STATUSES[number];

export interface IBankPaymentLine {
  employeeId: mongoose.Types.ObjectId;
  employeeCode?: string;
  employeeName: string;
  bankAccountNumber?: string;
  bankIfsc?: string;
  bankAccountName?: string;
  netPay: number;
  paymentReference?: string;
  status: BankPaymentLineStatus;
  reconciledAt?: Date | null;
  reconciliationNote?: string;
}

const BankPaymentLineSchema = new Schema<IBankPaymentLine>(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    employeeCode: { type: String },
    employeeName: { type: String, required: true },
    bankAccountNumber: { type: String },
    bankIfsc: { type: String },
    bankAccountName: { type: String },
    netPay: { type: Number, required: true },
    paymentReference: { type: String },
    status: { type: String, enum: BANK_PAYMENT_LINE_STATUSES, default: 'pending' },
    reconciledAt: { type: Date, default: null },
    reconciliationNote: { type: String, trim: true },
  },
  { _id: false }
);

export interface IBankPayment extends Document {
  workspaceId: mongoose.Types.ObjectId;
  payrollRunId: mongoose.Types.ObjectId;
  period: string;
  totalAmount: number;
  employeeCount: number;
  missingBankInfoCount: number;
  lines: IBankPaymentLine[];
  generatedBy: mongoose.Types.ObjectId;
  generatedByModel: 'User' | 'TeamMember';
}

const BankPaymentSchema = new Schema<IBankPayment>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', required: true },
    period: { type: String, required: true },
    totalAmount: { type: Number, default: 0 },
    employeeCount: { type: Number, default: 0 },
    missingBankInfoCount: { type: Number, default: 0 },
    lines: { type: [BankPaymentLineSchema], default: [] },
    generatedBy: { type: Schema.Types.ObjectId, refPath: 'generatedByModel', required: true },
    generatedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

BankPaymentSchema.index({ workspaceId: 1, payrollRunId: 1 });

export default mongoose.model<IBankPayment>('BankPayment', BankPaymentSchema);
