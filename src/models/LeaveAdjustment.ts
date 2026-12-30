import mongoose, { Document, Schema } from 'mongoose';

/**
 * Audit log for manual admin adjustments to a member's leave balance
 * (e.g. crediting a one-off bonus of days, or correcting a balance).
 * Separate from EarnedLeaveDeduction, which is only for the automatic
 * daily absence/short-hours job.
 */
export interface ILeaveAdjustment extends Document {
  workspaceId:   mongoose.Types.ObjectId;
  teamMemberId:  mongoose.Types.ObjectId;
  leaveTypeId:   mongoose.Types.ObjectId;
  year:          number;
  days:          number; // positive = credited, negative = deducted
  note?:         string;
  adjustedBy:    mongoose.Types.ObjectId; // User (owner) or TeamMember (admin) who made the change
  adjustedByModel: 'User' | 'TeamMember';
}

const LeaveAdjustmentSchema = new Schema<ILeaveAdjustment>(
  {
    workspaceId:  { type: Schema.Types.ObjectId, ref: 'User',       required: true },
    teamMemberId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    leaveTypeId:  { type: Schema.Types.ObjectId, ref: 'LeaveType',  required: true },
    year:         { type: Number, required: true },
    days:         { type: Number, required: true },
    note:         { type: String, trim: true },
    adjustedBy:      { type: Schema.Types.ObjectId, required: true, refPath: 'adjustedByModel' },
    adjustedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

LeaveAdjustmentSchema.index({ workspaceId: 1, teamMemberId: 1, createdAt: -1 });

export default mongoose.model<ILeaveAdjustment>('LeaveAdjustment', LeaveAdjustmentSchema);
