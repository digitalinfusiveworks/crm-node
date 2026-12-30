import mongoose, { Document, Schema } from 'mongoose';

/**
 * A post-lock correction (spec §8 Lock UI, §17 state machine "LOCKED →
 * ADJUSTMENT / REVERSAL / OFF-CYCLE"). A locked PayrollRun/PayrollEmployee
 * row is never mutated directly — an adjustment is a separate, additive
 * record that the NEXT payroll run (or a dedicated off-cycle run) will
 * pick up and apply, so the original run stays an immutable historical
 * fact.
 */

export const ADJUSTMENT_TYPES = ['correction', 'reversal', 'arrear'] as const;
export type AdjustmentType = typeof ADJUSTMENT_TYPES[number];

export const ADJUSTMENT_STATUSES = ['pending', 'applied', 'cancelled'] as const;
export type AdjustmentStatus = typeof ADJUSTMENT_STATUSES[number];

export interface IPayrollAdjustment extends Document {
  workspaceId: mongoose.Types.ObjectId;
  payrollRunId: mongoose.Types.ObjectId; // the LOCKED run this adjusts
  employeeId: mongoose.Types.ObjectId;

  type: AdjustmentType;
  componentId?: mongoose.Types.ObjectId | null;
  componentCode?: string;
  amount: number; // signed — positive adds to net pay, negative reduces it
  reason: string;

  status: AdjustmentStatus;
  appliedInRunId?: mongoose.Types.ObjectId | null; // ref PayrollRun — the run that eventually consumed this, once applied

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const PayrollAdjustmentSchema = new Schema<IPayrollAdjustment>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },

    type: { type: String, enum: ADJUSTMENT_TYPES, required: true },
    componentId: { type: Schema.Types.ObjectId, ref: 'SalaryComponent', default: null },
    componentCode: { type: String },
    amount: { type: Number, required: true },
    reason: { type: String, required: true, trim: true },

    status: { type: String, enum: ADJUSTMENT_STATUSES, default: 'pending' },
    appliedInRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', default: null },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

PayrollAdjustmentSchema.index({ workspaceId: 1, payrollRunId: 1 });
PayrollAdjustmentSchema.index({ workspaceId: 1, employeeId: 1, status: 1 });

export default mongoose.model<IPayrollAdjustment>('PayrollAdjustment', PayrollAdjustmentSchema);
