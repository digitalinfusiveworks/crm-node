import mongoose, { Document, Schema } from 'mongoose';

/**
 * Progressive income-tax slabs for TDS projection (spec §20 "Tax
 * calculations must be versioned by financial/tax year", §3.4 old vs new
 * regime). Unlike PF/ESI/PT (flat rate or flat per-slab amount), income tax
 * is genuinely progressive — each slab's rate applies only to the income
 * falling inside that slab — so `services/taxProjectionService.ts` walks
 * `slabs` cumulatively rather than picking a single matching row.
 *
 * Seeded defaults (see statutoryCalculationService.seedDefaultTaxSlabs) are
 * the standard published new/old regime slabs for reference only — same
 * "verify before production" caveat as StatutoryRule.
 */

export const TAX_REGIMES = ['old', 'new'] as const;
export type TaxRegime = typeof TAX_REGIMES[number];

export interface ITaxSlabRow {
  fromAmount: number;
  toAmount: number | null; // null = no upper bound
  ratePercent: number;
}

const TaxSlabRowSchema = new Schema<ITaxSlabRow>(
  { fromAmount: { type: Number, required: true, min: 0 }, toAmount: { type: Number, default: null }, ratePercent: { type: Number, required: true, min: 0, max: 100 } },
  { _id: false }
);

export interface ITaxSlab extends Document {
  workspaceId: mongoose.Types.ObjectId;
  regime: TaxRegime;
  financialYear: string;
  standardDeduction: number;
  slabs: ITaxSlabRow[];
  cessPercent: number; // health & education cess on computed tax
  // Section 87A rebate. Applies when taxable income <= rebateThreshold: tax is reduced by up to rebateMax.
  // marginalRelief: just above the threshold, tax payable is capped at (taxable income - threshold) so crossing it never costs more than the extra income.
  rebateThreshold: number;
  rebateMax: number;
  marginalRelief: boolean;
  effectiveFrom: Date;
  effectiveTo?: Date | null;
  isActive: boolean;
  isVerified: boolean;
  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  isDeleted: boolean;
}

const TaxSlabSchema = new Schema<ITaxSlab>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    regime: { type: String, enum: TAX_REGIMES, required: true },
    financialYear: { type: String, required: true },
    standardDeduction: { type: Number, default: 0, min: 0 },
    slabs: { type: [TaxSlabRowSchema], default: [] },
    cessPercent: { type: Number, default: 4, min: 0, max: 100 },
    rebateThreshold: { type: Number, default: 0, min: 0 },
    rebateMax: { type: Number, default: 0, min: 0 },
    marginalRelief: { type: Boolean, default: false },
    effectiveFrom: { type: Date, required: true },
    effectiveTo: { type: Date, default: null },
    isActive: { type: Boolean, default: true },
    isVerified: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

TaxSlabSchema.index({ workspaceId: 1, regime: 1, financialYear: 1, isDeleted: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } });

export default mongoose.model<ITaxSlab>('TaxSlab', TaxSlabSchema);
