import mongoose, { Document, Schema } from 'mongoose';

/**
 * Groups employees for payroll processing (spec §2.1 "Payroll Groups").
 * A payroll run is scoped to a group (or "all employees" when payrollGroupId
 * is omitted) — lets a workspace run, say, India monthly staff separately
 * from a contractor group with a different cycle.
 */

export interface IPayrollGroup extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  description?: string;
  isDefault: boolean;
  memberIds: mongoose.Types.ObjectId[]; // ref TeamMember
  isDeleted: boolean;
  deletedAt?: Date | null;
}

const PayrollGroupSchema = new Schema<IPayrollGroup>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true },
    description: { type: String, trim: true, default: '' },
    isDefault:   { type: Boolean, default: false },
    memberIds:   [{ type: Schema.Types.ObjectId, ref: 'TeamMember' }],
    isDeleted:   { type: Boolean, default: false },
    deletedAt:   { type: Date, default: null },
  },
  { timestamps: true }
);

PayrollGroupSchema.index({ workspaceId: 1, name: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } });
PayrollGroupSchema.index({ workspaceId: 1, isDeleted: 1 });

export default mongoose.model<IPayrollGroup>('PayrollGroup', PayrollGroupSchema);
