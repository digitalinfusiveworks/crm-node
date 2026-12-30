import mongoose, { Document, Schema } from 'mongoose';

/**
 * A configurable earning / deduction / employer-contribution definition
 * (spec §3.4). Salary Structures reference these by id rather than
 * hard-coding component logic, so a workspace can add "Shift Allowance" or
 * change how PF is calculated without a code change.
 *
 * Statutory components (PF/ESI/PT/TDS/LWF) use `calculationMethod:
 * 'statutory_percentage'` with `statutoryRatePercent` / `statutoryWageCeiling`
 * / `employerRatePercent` — a configurable slab-free approximation, not a
 * full versioned tax-rules engine (deferred per spec §20: "Final production
 * configuration must be validated against current applicable government
 * rules and reviewed by payroll/compliance specialists" — these defaults
 * are a starting point, not a compliance guarantee).
 */

export const COMPONENT_CATEGORIES = ['earning', 'deduction', 'employer_contribution'] as const;
export type ComponentCategory = typeof COMPONENT_CATEGORIES[number];

export const CALCULATION_METHODS = [
  'fixed',               // flat amount
  'percentage',          // % of another component (percentageOfComponentId) or of CTC/Basic
  'formula',             // simple arithmetic expression over other component codes, see payrollCalculationEngine
  'statutory_percentage', // % with a wage ceiling and optional separate employer rate (PF/ESI-style)
  'balancing',           // earning that absorbs whatever is left of monthly CTC after the other earnings + employer contributions (e.g. Special Allowance)
] as const;
export type CalculationMethod = typeof CALCULATION_METHODS[number];

export const STATUTORY_TYPES = ['PF', 'ESI', 'PT', 'LWF', 'TDS', 'NONE'] as const;
export type StatutoryType = typeof STATUTORY_TYPES[number];

export interface ISalaryComponent extends Document {
  workspaceId: mongoose.Types.ObjectId;

  name: string;
  code: string; // short unique key, e.g. "BASIC", "HRA", "PF_EMPLOYEE" — referenced by formulas and payslip rendering
  category: ComponentCategory;

  calculationMethod: CalculationMethod;
  fixedAmount?: number;                       // for 'fixed'
  percentageValue?: number;                   // for 'percentage' / 'statutory_percentage'
  percentageOfComponentId?: mongoose.Types.ObjectId | null; // for 'percentage' — null means "% of Annual/Monthly CTC"
  formulaExpression?: string;                 // for 'formula', e.g. "BASIC * 0.4" — evaluated by payrollCalculationEngine

  statutoryType: StatutoryType;
  statutoryWageCeiling?: number | null;       // e.g. PF wage ceiling ₹15,000/month — rate applies to min(wage, ceiling)
  employerRatePercent?: number | null;        // separate employer-side rate for statutory_percentage (e.g. PF employer 12% vs a different employee rate)

  isTaxable: boolean;
  isProRata: boolean;      // scaled by (paidDays / workingDays) for partial months
  isActive: boolean;
  displayOnPayslip: boolean;
  effectiveDate: Date;
  accountingCode?: string; // GL mapping placeholder (spec §3.4) — free text, no GL integration in this pass

  sortOrder: number;

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  isDeleted: boolean;
}

const SalaryComponentSchema = new Schema<ISalaryComponent>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    category: { type: String, enum: COMPONENT_CATEGORIES, required: true },

    calculationMethod: { type: String, enum: CALCULATION_METHODS, required: true },
    fixedAmount:        { type: Number, default: null, min: 0 },
    percentageValue:    { type: Number, default: null, min: 0, max: 1000 },
    percentageOfComponentId: { type: Schema.Types.ObjectId, ref: 'SalaryComponent', default: null },
    formulaExpression:  { type: String, default: null, trim: true },

    statutoryType:        { type: String, enum: STATUTORY_TYPES, default: 'NONE' },
    statutoryWageCeiling: { type: Number, default: null, min: 0 },
    employerRatePercent:  { type: Number, default: null, min: 0, max: 100 },

    isTaxable:        { type: Boolean, default: true },
    isProRata:        { type: Boolean, default: true },
    isActive:         { type: Boolean, default: true },
    displayOnPayslip: { type: Boolean, default: true },
    effectiveDate:    { type: Date, default: () => new Date() },
    accountingCode:   { type: String, trim: true },

    sortOrder: { type: Number, default: 0 },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

SalaryComponentSchema.index({ workspaceId: 1, code: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } });
SalaryComponentSchema.index({ workspaceId: 1, category: 1, isActive: 1 });

export default mongoose.model<ISalaryComponent>('SalaryComponent', SalaryComponentSchema);
