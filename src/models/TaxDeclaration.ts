import mongoose, { Document, Schema } from 'mongoose';

/**
 * One employee's tax setup for a financial year (spec §20 "Tax regime
 * selection", "Tax declarations", "Tax-saving investments", "Proof
 * submission"). `declaredDeductions` covers the common old-regime
 * investment sections (80C/80D/HRA/home-loan-interest/NPS/other) as
 * self-declared amounts; `proofSubmitted` gates whether the declared amount
 * or a reduced "provisional" amount is used once the proof-submission
 * window closes — a simplification of full proof-verification workflows,
 * which the source spec leaves as project convention (§30).
 */

export interface IDeclaredDeduction {
  section: string; // "80C" | "80D" | "HRA" | "HOME_LOAN_INTEREST" | "NPS_80CCD1B" | "OTHER"
  description?: string;
  declaredAmount: number;
  proofSubmitted: boolean;
}

const DeclaredDeductionSchema = new Schema<IDeclaredDeduction>(
  {
    section: { type: String, required: true },
    description: { type: String, trim: true },
    declaredAmount: { type: Number, required: true, min: 0 },
    proofSubmitted: { type: Boolean, default: false },
  },
  { _id: false }
);

export interface ITaxDeclaration extends Document {
  workspaceId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  financialYear: string;

  regime: 'old' | 'new';
  otherIncomeDeclared: number; // income from other sources the employee wants factored into TDS projection
  previousEmployerIncome: number; // income already taxed at a previous employer this FY (for accurate projection on mid-year joiners)
  previousEmployerTds: number;   // TDS already deducted by the previous employer this FY (Form 12B / Form 16 of previous employer)
  openingGross: number;          // taxable pay already paid BY THIS EMPLOYER earlier in the FY before payroll started here (admin-entered)
  openingTds: number;            // TDS already deducted by this employer earlier in the FY before payroll started here (admin-entered)
  declaredDeductions: IDeclaredDeduction[];

  status: 'draft' | 'submitted' | 'locked'; // locked once the FY's payroll has started consuming it
  submittedAt?: Date | null;

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const TaxDeclarationSchema = new Schema<ITaxDeclaration>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    financialYear: { type: String, required: true },

    regime: { type: String, enum: ['old', 'new'], default: 'new' },
    otherIncomeDeclared: { type: Number, default: 0, min: 0 },
    previousEmployerIncome: { type: Number, default: 0, min: 0 },
    previousEmployerTds: { type: Number, default: 0, min: 0 },
    openingGross: { type: Number, default: 0, min: 0 },
    openingTds: { type: Number, default: 0, min: 0 },
    declaredDeductions: { type: [DeclaredDeductionSchema], default: [] },

    status: { type: String, enum: ['draft', 'submitted', 'locked'], default: 'draft' },
    submittedAt: { type: Date, default: null },

    createdBy: { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

TaxDeclarationSchema.index({ workspaceId: 1, employeeId: 1, financialYear: 1 }, { unique: true });

export default mongoose.model<ITaxDeclaration>('TaxDeclaration', TaxDeclarationSchema);
