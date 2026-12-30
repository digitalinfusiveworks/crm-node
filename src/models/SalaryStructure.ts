import mongoose, { Document, Schema } from 'mongoose';

/**
 * A versioned salary structure "template" (spec §3.5) — a named bundle of
 * components (e.g. "Standard - Engineering") that `EmployeeSalary`
 * assignments are built from. Versions live embedded on the structure
 * (same effective-dated-subdocument shape as `BlogPostRevision` elsewhere
 * in this codebase) rather than a separate collection, since a version is
 * never queried independently of its parent structure.
 *
 * Editing an existing, already-in-use version is not allowed once it has
 * been assigned to an employee (see controllers/salaryStructures.ts) —
 * changes create a NEW version instead, so a past payroll run's snapshot
 * (frozen on PayrollEmployee/Payslip) never silently drifts.
 */

export interface IStructureComponentRef {
  componentId: mongoose.Types.ObjectId;
  code: string;     // denormalized snapshot of SalaryComponent.code at the time this version was saved
  name: string;      // denormalized snapshot of SalaryComponent.name
  category: 'earning' | 'deduction' | 'employer_contribution';
}

const StructureComponentRefSchema = new Schema<IStructureComponentRef>(
  {
    componentId: { type: Schema.Types.ObjectId, ref: 'SalaryComponent', required: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    category: { type: String, enum: ['earning', 'deduction', 'employer_contribution'], required: true },
  },
  { _id: false }
);

export interface ISalaryStructureVersion {
  _id: mongoose.Types.ObjectId;
  version: number;
  effectiveFrom: Date;
  effectiveTo?: Date | null; // null = open-ended / current
  components: IStructureComponentRef[];
  eligibilityNote?: string; // free-text eligibility condition (spec doesn't define a rules DSL — TBD/project convention)
  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  createdAt: Date;
}

const SalaryStructureVersionSchema = new Schema<ISalaryStructureVersion>(
  {
    version: { type: Number, required: true },
    effectiveFrom: { type: Date, required: true },
    effectiveTo:   { type: Date, default: null },
    components: { type: [StructureComponentRefSchema], default: [] },
    eligibilityNote: { type: String, trim: true },
    createdBy:      { type: Schema.Types.ObjectId, refPath: 'versions.createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    createdAt: { type: Date, default: () => new Date() },
  },
  { _id: true }
);

export interface ISalaryStructure extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  description?: string;
  currency: string;
  payFrequency: 'monthly' | 'bi-weekly' | 'weekly' | 'custom';
  versions: ISalaryStructureVersion[];
  isActive: boolean;
  isDeleted: boolean;

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const SalaryStructureSchema = new Schema<ISalaryStructure>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    currency: { type: String, default: 'INR' },
    payFrequency: { type: String, enum: ['monthly', 'bi-weekly', 'weekly', 'custom'], default: 'monthly' },
    versions: { type: [SalaryStructureVersionSchema], default: [] },
    isActive: { type: Boolean, default: true },
    isDeleted: { type: Boolean, default: false },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

SalaryStructureSchema.index({ workspaceId: 1, name: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } });
SalaryStructureSchema.index({ workspaceId: 1, isActive: 1 });

export default mongoose.model<ISalaryStructure>('SalaryStructure', SalaryStructureSchema);
