import mongoose, { Document, Schema } from 'mongoose';

/**
 * Workspace-level payroll configuration — one document per workspace
 * (upserted, same pattern as `currency`/`wfhSettings` living directly on
 * `User` for a single-tenant-per-workspace setting). Kept as its own
 * collection rather than fields on `User` because it has enough shape
 * (rounding rules, cut-off day, tax year) to warrant its own audit trail
 * via PayrollAuditLog, and because "is configuration complete" is a gate
 * payroll runs check before they'll calculate (spec §3.2).
 */

export const PAYROLL_FREQUENCIES = ['monthly', 'bi-weekly', 'weekly', 'custom'] as const;
export type PayrollFrequency = typeof PAYROLL_FREQUENCIES[number];

export const ROUNDING_RULES = ['nearest', 'up', 'down', 'none'] as const;
export type RoundingRule = typeof ROUNDING_RULES[number];

export interface IPayrollConfiguration extends Document {
  workspaceId: mongoose.Types.ObjectId;

  legalEntityName: string;
  payrollEntityName?: string;

  frequency: PayrollFrequency;
  payDayOfMonth: number;       // 1-28 — day of the following/same month salaries are paid
  cutOffDayOfMonth: number;    // 1-28 — last day inputs are accepted for the period
  workingDaysPerWeek: number;  // 5 or 6, used for pro-rata day counts
  weekends: number[];          // 0=Sun..6=Sat, days excluded from "working days"

  currency: string;
  financialYearStartMonth: number; // 1-12, India default = 4 (April)
  taxYearStartMonth: number;       // usually same as FY start
  timezone: string;                // IANA tz, defaults to Asia/Kolkata

  roundingRule: RoundingRule;
  decimalPlaces: number; // 0 or 2 — most India payroll rounds net pay to whole rupees

  isComplete: boolean; // computed on save — true once the required fields above are filled

  updatedBy?: mongoose.Types.ObjectId;
  updatedByModel?: 'User' | 'TeamMember';
}

const PayrollConfigurationSchema = new Schema<IPayrollConfiguration>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },

    legalEntityName:   { type: String, trim: true, default: '' },
    payrollEntityName: { type: String, trim: true, default: '' },

    frequency:          { type: String, enum: PAYROLL_FREQUENCIES, default: 'monthly' },
    payDayOfMonth:       { type: Number, default: 1, min: 1, max: 28 },
    cutOffDayOfMonth:    { type: Number, default: 25, min: 1, max: 28 },
    workingDaysPerWeek:  { type: Number, default: 6, min: 4, max: 7 },
    weekends:            { type: [Number], default: [0] },

    currency:                { type: String, default: 'INR' },
    financialYearStartMonth: { type: Number, default: 4, min: 1, max: 12 },
    taxYearStartMonth:       { type: Number, default: 4, min: 1, max: 12 },
    timezone:                { type: String, default: 'Asia/Kolkata' },

    roundingRule:   { type: String, enum: ROUNDING_RULES, default: 'nearest' },
    decimalPlaces:  { type: Number, default: 0, min: 0, max: 2 },

    isComplete: { type: Boolean, default: false },

    updatedBy:      { type: Schema.Types.ObjectId, refPath: 'updatedByModel' },
    updatedByModel: { type: String, enum: ['User', 'TeamMember'] },
  },
  { timestamps: true }
);

/**
 * Single definition of "complete". Used by the save hook AND by the controllers:
 * `PUT /configuration` writes with findOneAndUpdate, which does NOT run `pre('save')`,
 * so the stored flag alone can't be trusted - always derive it from the fields.
 */
export function computeIsComplete(c: { legalEntityName?: string | null; currency?: string | null; frequency?: string | null }): boolean {
  return !!(c.legalEntityName && String(c.legalEntityName).trim() && c.currency && c.frequency);
}

PayrollConfigurationSchema.pre('save', function () {
  this.isComplete = computeIsComplete(this);
});

export default mongoose.model<IPayrollConfiguration>('PayrollConfiguration', PayrollConfigurationSchema);
