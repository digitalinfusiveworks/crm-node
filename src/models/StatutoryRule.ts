import mongoose, { Document, Schema } from 'mongoose';

/**
 * Versioned statutory rate table (spec §20 Phase 6 — "Rules, rates,
 * thresholds, slabs...must not be hard-coded" and "Tax calculations must be
 * versioned by financial/tax year"). Replaces the old approach of typing a
 * rate directly onto a SalaryComponent (models/SalaryComponent.ts still
 * carries `statutoryType`/`statutoryWageCeiling`/`employerRatePercent` as a
 * fallback for workspaces that never configure a rule) — once a
 * StatutoryRule exists for a given type + financial year, it is the source
 * of truth the calculation engine looks up (see services/
 * statutoryCalculationService.ts), so a rate change never requires editing
 * component code and every historical run stays reproducible against the
 * rule version that was active when it was calculated.
 *
 * PT (Professional Tax) is state-slab-based rather than a flat percentage,
 * so `slabs` is used for PT/TDS-shaped rules and `ratePercent` for flat-rate
 * ones (PF/ESI/LWF). LWF is often a small fixed amount rather than a
 * percentage, hence `fixedAmount`.
 *
 * IMPORTANT — seeded defaults (see services/statutoryCalculationService.ts
 * `seedDefaultStatutoryRules`) are standard, commonly-published India rates
 * as a starting point only. Per spec §20: "Final production configuration
 * must be validated against current applicable government rules and
 * reviewed by payroll/compliance specialists" before relying on them for a
 * real payroll run — `isVerified` tracks whether a workspace admin has
 * confirmed a rule after review.
 */

export const STATUTORY_RULE_TYPES = ['PF', 'ESI', 'PT', 'LWF'] as const;
export type StatutoryRuleType = typeof STATUTORY_RULE_TYPES[number];

export interface IStatutorySlab {
  uptoAmount: number | null; // null = no upper bound (last slab)
  amount: number; // flat amount deducted for income in this slab (PT is typically a flat per-slab amount, not a %)
}

const StatutorySlabSchema = new Schema<IStatutorySlab>(
  { uptoAmount: { type: Number, default: null }, amount: { type: Number, required: true, min: 0 } },
  { _id: false }
);

export interface IStatutoryRule extends Document {
  workspaceId: mongoose.Types.ObjectId;

  type: StatutoryRuleType;
  state?: string | null; // required for PT (state-specific slabs); null for PF/ESI/LWF (national)
  financialYear: string; // "2026-2027"

  // Flat-rate types (PF/ESI)
  employeeRatePercent?: number | null;
  employerRatePercent?: number | null;
  wageCeiling?: number | null; // rate applies to min(wage, ceiling); null = uncapped

  // Fixed-amount type (LWF — usually a small flat monthly/half-yearly contribution)
  fixedEmployeeAmount?: number | null;
  fixedEmployerAmount?: number | null;

  // Slab type (PT — monthly gross salary slabs, state-specific)
  slabs: IStatutorySlab[];

  effectiveFrom: Date;
  effectiveTo?: Date | null;
  isActive: boolean;
  isVerified: boolean; // true once a workspace admin has confirmed this rate against current government rules
  notes?: string;

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  isDeleted: boolean;
}

const StatutoryRuleSchema = new Schema<IStatutoryRule>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    type: { type: String, enum: STATUTORY_RULE_TYPES, required: true },
    state: { type: String, default: null, trim: true },
    financialYear: { type: String, required: true },

    employeeRatePercent: { type: Number, default: null, min: 0, max: 100 },
    employerRatePercent: { type: Number, default: null, min: 0, max: 100 },
    wageCeiling: { type: Number, default: null, min: 0 },

    fixedEmployeeAmount: { type: Number, default: null, min: 0 },
    fixedEmployerAmount: { type: Number, default: null, min: 0 },

    slabs: { type: [StatutorySlabSchema], default: [] },

    effectiveFrom: { type: Date, required: true },
    effectiveTo: { type: Date, default: null },
    isActive: { type: Boolean, default: true },
    isVerified: { type: Boolean, default: false },
    notes: { type: String, trim: true },

    createdBy: { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

StatutoryRuleSchema.index({ workspaceId: 1, type: 1, financialYear: 1, state: 1, isDeleted: 1 });

export default mongoose.model<IStatutoryRule>('StatutoryRule', StatutoryRuleSchema);
