import mongoose, { Document, Schema } from 'mongoose';

export const MILESTONE_STATUSES = ['upcoming', 'reached', 'missed'] as const;
export type MilestoneStatus = typeof MILESTONE_STATUSES[number];

/**
 * A dated marker on a project — "Design sign-off", "Client demo", "Go live".
 *
 * Deliberately available on BOTH presets. Non-IT teams need a "when does this
 * land" story but won't run sprints, and a milestone gives them a timeline
 * without shipping a full Gantt. See PROJECT_MANAGEMENT_PLAN.md §1.
 */
export interface IMilestone extends Document {
  workspaceId: mongoose.Types.ObjectId;
  projectId:   mongoose.Types.ObjectId;

  name:         string;
  description?: string;
  dueDate:      Date;

  status:     MilestoneStatus;
  reachedAt?: Date | null;

  order: number;

  isDeleted:  boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const MilestoneSchema = new Schema<IMilestone>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User',    required: true },
    projectId:   { type: Schema.Types.ObjectId, ref: 'Project', required: true },

    name:        { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    dueDate:     { type: Date,   required: true },

    status:    { type: String, enum: MILESTONE_STATUSES, default: 'upcoming' },
    reachedAt: { type: Date, default: null },

    order: { type: Number, default: 0 },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

MilestoneSchema.index({ workspaceId: 1, projectId: 1, isDeleted: 1, dueDate: 1 });

export default mongoose.model<IMilestone>('Milestone', MilestoneSchema);
