import mongoose, { Document, Schema } from 'mongoose';

export interface ILeaveType extends Document {
  workspaceId:      mongoose.Types.ObjectId;
  name:             string;
  description?:     string;
  daysPerYear:      number;
  allowRollover:    boolean;
  color:            string;
  isActive:         boolean;
  createdBy:        mongoose.Types.ObjectId;
  // System-default types (e.g. "Earned Leave") are auto-created per workspace at signup.
  // They cannot be renamed or deactivated, accrue monthly rather than all at once,
  // and are the target of automatic absence / short-hours deductions.
  isSystemDefault:  boolean;
  creditMode?:      'monthly' | 'yearly' | 'flexi'; // see utils/leaveCredit.ts
}

const LeaveTypeSchema = new Schema<ILeaveType>(
  {
    workspaceId:   { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:          { type: String, required: true, trim: true },
    description:   { type: String, trim: true },
    daysPerYear:   { type: Number, required: true, min: 0 },
    allowRollover: { type: Boolean, default: false },
    color:         { type: String, default: '#6366f1' },
    isActive:      { type: Boolean, default: true },
    createdBy:     { type: Schema.Types.ObjectId, ref: 'User', required: true },
    isSystemDefault: { type: Boolean, default: false },
    // No default on purpose: a missing value marks a type that still needs the one-time migration.
    creditMode:    { type: String, enum: ['monthly', 'yearly', 'flexi'] },
  },
  { timestamps: true }
);

// Unique name per workspace
LeaveTypeSchema.index({ workspaceId: 1, name: 1 }, { unique: true });

export default mongoose.model<ILeaveType>('LeaveType', LeaveTypeSchema);
