import mongoose, { Document, Schema } from 'mongoose';

export const TIMESHEET_STATUSES = ['draft', 'submitted', 'approved', 'rejected'] as const;
export type TimesheetStatus = (typeof TIMESHEET_STATUSES)[number];

/**
 * One line of a person's hand-filled timesheet (Utility module).
 * Separate from TimeLog, which is the automatic task clock in Projects: the two share nothing.
 */
export interface ITimesheetEntry extends Document {
  workspaceId: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  ownerModel: 'User' | 'TeamMember';
  dateKey: string;
  minutes: number;
  description: string;
  /** Longer remarks for whoever reviews the entry. */
  notes: string;
  status: TimesheetStatus;
  submittedAt?: Date | null;
  reviewerId?: mongoose.Types.ObjectId | null;
  reviewerModel?: 'User' | 'TeamMember' | null;
  reviewedBy?: mongoose.Types.ObjectId | null;
  reviewedAt?: Date | null;
  reviewNote?: string | null;
  isDeleted: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const TimesheetEntrySchema = new Schema<ITimesheetEntry>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ownerId: { type: Schema.Types.ObjectId, required: true },
    ownerModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    dateKey: { type: String, required: true },
    minutes: { type: Number, required: true, min: 1, max: 1440 },
    description: { type: String, required: true, trim: true, maxlength: 1000 },
    notes: { type: String, trim: true, maxlength: 2000, default: '' },
    status: { type: String, enum: TIMESHEET_STATUSES, default: 'draft' },
    submittedAt: { type: Date, default: null },
    reviewerId: { type: Schema.Types.ObjectId, default: null },
    reviewerModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    reviewedBy: { type: Schema.Types.ObjectId, default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, maxlength: 500, default: null },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

TimesheetEntrySchema.index({ workspaceId: 1, ownerId: 1, isDeleted: 1, dateKey: 1 });
TimesheetEntrySchema.index({ workspaceId: 1, status: 1, reviewerId: 1 });

export default mongoose.model<ITimesheetEntry>('TimesheetEntry', TimesheetEntrySchema);
