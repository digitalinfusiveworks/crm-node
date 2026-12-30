import mongoose, { Document, Schema } from 'mongoose';

/**
 * Annual tax certificate record (spec §20 "Form 16"). Rendered on demand as
 * a PDF (utils/form16Pdf.ts) from the employee's full-year PayrollEmployee
 * rows + TaxDeclaration, same "frozen snapshot, regenerate on demand"
 * pattern as Payslip — this document just tracks generation/versioning so
 * repeated downloads don't silently drift if the underlying data changes
 * mid-year (a regenerate bumps `version` and is audited, exactly like a
 * payslip regeneration).
 */

export interface IForm16 extends Document {
  workspaceId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  financialYear: string;

  grossSalary: number;
  totalExemptions: number;
  standardDeduction: number;
  totalDeductionsClaimed: number; // 80C/80D/etc from TaxDeclaration
  taxableIncome: number;
  totalTaxDeducted: number; // sum of TDS actually deducted across the FY's payroll runs

  regime: 'old' | 'new';
  version: number;
  generatedAt: Date;

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const Form16Schema = new Schema<IForm16>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    financialYear: { type: String, required: true },

    grossSalary: { type: Number, default: 0 },
    totalExemptions: { type: Number, default: 0 },
    standardDeduction: { type: Number, default: 0 },
    totalDeductionsClaimed: { type: Number, default: 0 },
    taxableIncome: { type: Number, default: 0 },
    totalTaxDeducted: { type: Number, default: 0 },

    regime: { type: String, enum: ['old', 'new'], default: 'new' },
    version: { type: Number, default: 1 },
    generatedAt: { type: Date, default: () => new Date() },

    createdBy: { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

Form16Schema.index({ workspaceId: 1, employeeId: 1, financialYear: 1 }, { unique: true });

export default mongoose.model<IForm16>('Form16', Form16Schema);
