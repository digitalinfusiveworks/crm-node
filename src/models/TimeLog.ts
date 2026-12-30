import mongoose, { Document, Schema } from 'mongoose';

export const TIMELOG_STATUSES = ['draft', 'submitted', 'approved', 'rejected'] as const;
export type TimeLogStatus = typeof TIMELOG_STATUSES[number];

/** 'auto' = started and stopped by the task's status (services/autoTimer.ts). */
export const TIMELOG_SOURCES = ['timer', 'manual', 'auto'] as const;
export type TimeLogSource = typeof TIMELOG_SOURCES[number];

/** Why an automatic clock stopped. */
export const TIMELOG_STOP_REASONS = ['status', 'checkout', 'auto_checkout', 'leave', 'cap', 'day_split'] as const;
export type TimeLogStopReason = typeof TIMELOG_STOP_REASONS[number];

/**
 * One entry of tracked time.
 *
 * Deliberately separate from Attendance. Attendance answers "were you at
 * work"; this answers "what did you spend it on". They meet in exactly one
 * report (logged ÷ attended = utilisation) and share no writes. Worth saying
 * out loud in the UI too, or support will ask why check-in didn't start a timer.
 */
export interface ITimeLog extends Document {
  workspaceId: mongoose.Types.ObjectId;
  projectId:   mongoose.Types.ObjectId;
  /** Optional, so project-level "general" time is loggable. */
  taskId?: mongoose.Types.ObjectId | null;

  memberId:    mongoose.Types.ObjectId;
  memberModel: 'User' | 'TeamMember';

  /**
   * 'YYYY-MM-DD' in the workspace's timezone, computed once at write time.
   * Storing it rather than deriving it on every read makes the timesheet a
   * simple group-by, and it survives the per-workspace timezone migration —
   * the value is computed with whatever tz logic is current.
   */
  dateKey: string;

  startedAt: Date;
  /** null while a timer is running. */
  endedAt?: Date | null;
  durationMinutes: number;

  description?: string;
  billable: boolean;
  source: TimeLogSource;

  status: TimeLogStatus;
  reviewerId?:    mongoose.Types.ObjectId | null;
  reviewerModel?: 'User' | 'TeamMember' | null;
  reviewNote?:    string;
  reviewedAt?:    Date | null;
  submittedAt?:   Date | null;

  /** Set by the idle-timer guard when a forgotten timer is auto-stopped. */
  autoStopped: boolean;

  stopReason?: TimeLogStopReason | null;

  isDeleted:  boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const TimeLogSchema = new Schema<ITimeLog>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User',    required: true },
    projectId:   { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    taskId:      { type: Schema.Types.ObjectId, ref: 'Task',    default: null },

    memberId:    { type: Schema.Types.ObjectId, refPath: 'memberModel', required: true },
    memberModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    dateKey: { type: String, required: true },

    startedAt:       { type: Date, required: true },
    endedAt:         { type: Date, default: null },
    durationMinutes: { type: Number, default: 0, min: 0 },

    description: { type: String, trim: true },
    billable:    { type: Boolean, default: false },
    source:      { type: String, enum: TIMELOG_SOURCES, default: 'manual' },

    status:        { type: String, enum: TIMELOG_STATUSES, default: 'draft' },
    reviewerId:    { type: Schema.Types.ObjectId, refPath: 'reviewerModel', default: null },
    reviewerModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    reviewNote:    { type: String, trim: true },
    reviewedAt:    { type: Date, default: null },
    submittedAt:   { type: Date, default: null },

    autoStopped: { type: Boolean, default: false },

    stopReason:      { type: String, enum: [...TIMELOG_STOP_REASONS, null], default: null },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// ONE running timer per person, enforced at the DB rather than hoped for in
// app code — two tabs, two "start" clicks, and app-level checks lose the race.
TimeLogSchema.index(
  { memberId: 1 },
  { unique: true, partialFilterExpression: { endedAt: null, isDeleted: false } }
);

TimeLogSchema.index({ workspaceId: 1, memberId: 1, dateKey: 1 });
TimeLogSchema.index({ workspaceId: 1, projectId: 1, dateKey: 1 });
TimeLogSchema.index({ workspaceId: 1, taskId: 1 });
TimeLogSchema.index({ workspaceId: 1, reviewerId: 1, status: 1 });
TimeLogSchema.index({ workspaceId: 1, billable: 1, status: 1 });
TimeLogSchema.index({ endedAt: 1, source: 1 });

export default mongoose.model<ITimeLog>('TimeLog', TimeLogSchema);
