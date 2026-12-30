import mongoose, { Document, Schema } from 'mongoose';

export const SPRINT_STATUSES = ['planned', 'active', 'completed'] as const;
export type SprintStatus = typeof SPRINT_STATUSES[number];

/**
 * A scope change made AFTER the sprint started.
 *
 * This costs almost nothing to record and it is what lets the burndown draw a
 * scope line above the ideal line. Without it, a sprint that grew mid-flight
 * renders as a team that missed its commitment — and "what got added after we
 * started?" is the first question in every retro.
 */
export interface IScopeChange {
  taskId: mongoose.Types.ObjectId;
  taskKey?: string;
  action: 'added' | 'removed';
  /** What moved, counted without double-counting parents and their subtasks. */
  points: number;
  hours: number;
  /** Work items moved (the task plus non-subtask children). */
  count: number;
  at: Date;
  by?: string;
}

const ScopeChangeSchema = new Schema<IScopeChange>(
  {
    taskId:  { type: Schema.Types.ObjectId, ref: 'Task', required: true },
    taskKey: { type: String },
    action:  { type: String, enum: ['added', 'removed'], required: true },
    points:  { type: Number, default: 0 },
    // Recorded so the burndown can plot scope in hours too. Entries written
    // before this field existed read as 0 hours / 1 item.
    hours:   { type: Number, default: 0 },
    count:   { type: Number, default: 1 },
    at:      { type: Date, default: () => new Date() },
    by:      { type: String },
  },
  { _id: false }
);

/** Committed scope captured at start — the burndown's baseline. */
export interface ISprintSnapshot {
  taskIds: mongoose.Types.ObjectId[];
  totalPoints: number;
  totalEstimateHours: number;
  totalTasks: number;
  takenAt: Date;
}

const SnapshotSchema = new Schema<ISprintSnapshot>(
  {
    taskIds:            { type: [Schema.Types.ObjectId], default: [] },
    totalPoints:        { type: Number, default: 0 },
    totalEstimateHours: { type: Number, default: 0 },
    totalTasks:         { type: Number, default: 0 },
    takenAt:            { type: Date, default: () => new Date() },
  },
  { _id: false }
);

export interface ISprint extends Document {
  workspaceId: mongoose.Types.ObjectId;
  projectId:   mongoose.Types.ObjectId;

  /** Sprints are per team on a project that has teams; null on a team-less one. */
  teamId?: mongoose.Types.ObjectId | null;

  name: string;
  goal?: string;

  startDate: Date;
  endDate:   Date;

  status: SprintStatus;
  startedAt?:   Date | null;
  completedAt?: Date | null;

  capacityPoints?: number | null;
  capacityHours?:  number | null;

  snapshot?: ISprintSnapshot | null;
  scopeChanges: IScopeChange[];

  /** The retro happens whether or not the tool supports it — this is where it lands. */
  retrospective?: string;

  isDeleted:  boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const SprintSchema = new Schema<ISprint>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User',    required: true },
    projectId:   { type: Schema.Types.ObjectId, ref: 'Project', required: true },

    teamId: { type: Schema.Types.ObjectId, ref: 'EmployeeTeam', default: null },

    name: { type: String, required: true, trim: true },
    goal: { type: String, trim: true },

    startDate: { type: Date, required: true },
    endDate:   { type: Date, required: true },

    status:      { type: String, enum: SPRINT_STATUSES, default: 'planned' },
    startedAt:   { type: Date, default: null },
    completedAt: { type: Date, default: null },

    capacityPoints: { type: Number, default: null, min: 0 },
    capacityHours:  { type: Number, default: null, min: 0 },

    snapshot:     { type: SnapshotSchema, default: null },
    scopeChanges: { type: [ScopeChangeSchema], default: [] },

    retrospective: { type: String, trim: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// One active sprint per project PER TEAM, enforced at the DB rather than in app
// code. (A team-less project has teamId null, so it still gets exactly one.)
// The older { projectId, status } index must be dropped — see
// scripts/migrate-project-teams.ts and dropLegacySprintIndex().
SprintSchema.index(
  { projectId: 1, teamId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'active', isDeleted: false } }
);
SprintSchema.index({ workspaceId: 1, projectId: 1, isDeleted: 1, startDate: -1 });

export default mongoose.model<ISprint>('Sprint', SprintSchema);