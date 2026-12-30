import mongoose, { Document, Schema } from 'mongoose';

/**
 * A salary revision request/record (spec §3.7): Increment, Promotion, Role
 * change, Location change, Compensation correction. Approving one creates a
 * new `EmployeeSalary` row effective on `effectiveDate` and closes the
 * previous one — see controllers/employeeSalary.ts `approveSalaryRevision`.
 */

export const REVISION_REASONS = [
  'increment', 'promotion', 'role_change', 'location_change', 'compensation_correction',
] as const;
export type RevisionReason = typeof REVISION_REASONS[number];

export const REVISION_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type RevisionStatus = typeof REVISION_STATUSES[number];

export interface IRevisionComponentInput {
  componentId: mongoose.Types.ObjectId;
  code: string;
  name: string;
  category: 'earning' | 'deduction' | 'employer_contribution';
  amount: number;
}

const RevisionComponentInputSchema = new Schema<IRevisionComponentInput>(
  {
    componentId: { type: Schema.Types.ObjectId, ref: 'SalaryComponent', required: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    category: { type: String, enum: ['earning', 'deduction', 'employer_contribution'], required: true },
    amount: { type: Number, required: true },
  },
  { _id: false }
);

export interface ISalaryRevision extends Document {
  workspaceId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;

  currentSalaryId?: mongoose.Types.ObjectId | null; // ref EmployeeSalary — the row being superseded, if one exists

  reason: RevisionReason;
  note?: string;

  proposedSalaryStructureId: mongoose.Types.ObjectId;
  proposedSalaryStructureVersionId: mongoose.Types.ObjectId;
  proposedAnnualCTC: number;
  proposedMonthlyCTC: number;
  proposedComponents: IRevisionComponentInput[];

  effectiveDate: Date;

  status: RevisionStatus;

  requestedBy: mongoose.Types.ObjectId;
  requestedByModel: 'User' | 'TeamMember';

  reviewedBy?: mongoose.Types.ObjectId | null;
  reviewedByModel?: 'User' | 'TeamMember' | null;
  reviewedAt?: Date | null;
  reviewNote?: string;

  resultingSalaryId?: mongoose.Types.ObjectId | null; // ref EmployeeSalary — set once approved and applied
}

const SalaryRevisionSchema = new Schema<ISalaryRevision>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId:  { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },

    currentSalaryId: { type: Schema.Types.ObjectId, ref: 'EmployeeSalary', default: null },

    reason: { type: String, enum: REVISION_REASONS, required: true },
    note: { type: String, trim: true },

    proposedSalaryStructureId:        { type: Schema.Types.ObjectId, ref: 'SalaryStructure', required: true },
    proposedSalaryStructureVersionId: { type: Schema.Types.ObjectId, required: true },
    proposedAnnualCTC:  { type: Number, required: true, min: 0 },
    proposedMonthlyCTC: { type: Number, required: true, min: 0 },
    proposedComponents: { type: [RevisionComponentInputSchema], default: [] },

    effectiveDate: { type: Date, required: true },

    status: { type: String, enum: REVISION_STATUSES, default: 'pending' },

    requestedBy:      { type: Schema.Types.ObjectId, refPath: 'requestedByModel', required: true },
    requestedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    reviewedBy:      { type: Schema.Types.ObjectId, refPath: 'reviewedByModel', default: null },
    reviewedByModel: { type: String, enum: ['User', 'TeamMember'], default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, trim: true },

    resultingSalaryId: { type: Schema.Types.ObjectId, ref: 'EmployeeSalary', default: null },
  },
  { timestamps: true }
);

SalaryRevisionSchema.index({ workspaceId: 1, employeeId: 1, createdAt: -1 });
SalaryRevisionSchema.index({ workspaceId: 1, status: 1 });

export default mongoose.model<ISalaryRevision>('SalaryRevision', SalaryRevisionSchema);
