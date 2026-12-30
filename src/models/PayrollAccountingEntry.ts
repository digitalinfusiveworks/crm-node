import mongoose, { Document, Schema } from 'mongoose';

/**
 * A generic accounting/GL export generated against a payroll run (spec
 * §25 "Salary Expense → Department/Cost Center → General Ledger Account").
 * No specific ERP/accounting system is named in the source spec (§30), so
 * this maps each SalaryComponent's `accountingCode` (already a free-text
 * field on the component, see models/SalaryComponent.ts) into GL-style
 * debit/credit rows an admin can import into whichever accounting package
 * they use — it never recalculates payroll (spec "must not require
 * duplicate payroll calculations"), it only re-groups already-computed
 * PayrollEmployee totals by component/department/cost-center.
 */

export interface IAccountingEntryLine {
  glAccountCode: string; // from SalaryComponent.accountingCode, or a fallback bucket like "UNMAPPED_EARNING"
  glAccountName: string;
  department?: string;
  costCenter?: string;
  debit: number;
  credit: number;
}

const AccountingEntryLineSchema = new Schema<IAccountingEntryLine>(
  {
    glAccountCode: { type: String, required: true },
    glAccountName: { type: String, required: true },
    department: { type: String },
    costCenter: { type: String },
    debit: { type: Number, default: 0 },
    credit: { type: Number, default: 0 },
  },
  { _id: false }
);

export interface IPayrollAccountingEntry extends Document {
  workspaceId: mongoose.Types.ObjectId;
  payrollRunId: mongoose.Types.ObjectId;
  period: string;
  lines: IAccountingEntryLine[];
  totalDebit: number;
  totalCredit: number;
  generatedBy: mongoose.Types.ObjectId;
  generatedByModel: 'User' | 'TeamMember';
}

const PayrollAccountingEntrySchema = new Schema<IPayrollAccountingEntry>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', required: true },
    period: { type: String, required: true },
    lines: { type: [AccountingEntryLineSchema], default: [] },
    totalDebit: { type: Number, default: 0 },
    totalCredit: { type: Number, default: 0 },
    generatedBy: { type: Schema.Types.ObjectId, refPath: 'generatedByModel', required: true },
    generatedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

PayrollAccountingEntrySchema.index({ workspaceId: 1, payrollRunId: 1 });

export default mongoose.model<IPayrollAccountingEntry>('PayrollAccountingEntry', PayrollAccountingEntrySchema);
