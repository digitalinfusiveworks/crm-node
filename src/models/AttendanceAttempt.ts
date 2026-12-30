import mongoose, { Document, Schema } from 'mongoose';

/** A check-in/out that was refused, flagged or let through as an exception. Kept 180 days, then deleted. */
export interface IAttendanceAttempt extends Document {
  workspaceId: mongoose.Types.ObjectId;
  teamMemberId: mongoose.Types.ObjectId;
  action: 'checkin' | 'checkout';
  outcome: 'rejected' | 'flagged' | 'exception';
  code?: string | null;
  mode: 'office' | 'wfh';
  distanceMeters?: number | null;
  radiusMeters?: number | null;
  accuracy?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  flags: string[];
  createdAt: Date;
}

export const ATTEMPT_RETENTION_DAYS = 180;

const AttendanceAttemptSchema = new Schema<IAttendanceAttempt>(
  {
    workspaceId:  { type: Schema.Types.ObjectId, ref: 'User', required: true },
    teamMemberId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    action:       { type: String, enum: ['checkin', 'checkout'], required: true },
    outcome:      { type: String, enum: ['rejected', 'flagged', 'exception'], required: true },
    code:         { type: String, default: null },
    mode:         { type: String, enum: ['office', 'wfh'], default: 'office' },
    distanceMeters: Number,
    radiusMeters:   Number,
    accuracy:       Number,
    // Raw coordinates are only returned when a query asks for them (owner / Admin reports).
    latitude:  { type: Number, select: false },
    longitude: { type: Number, select: false },
    flags:     { type: [String], default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

AttendanceAttemptSchema.index({ workspaceId: 1, createdAt: -1 });
AttendanceAttemptSchema.index({ createdAt: 1 }, { expireAfterSeconds: ATTEMPT_RETENTION_DAYS * 24 * 60 * 60 });

export default mongoose.model<IAttendanceAttempt>('AttendanceAttempt', AttendanceAttemptSchema);
