import mongoose, { Document, Schema } from 'mongoose';

/**
 * Relationships between tasks.
 *
 * This replaced an embedded `Task.dependencies[]` array, which was the wrong
 * shape for three reasons: it only modelled blocking, it stored BOTH
 * directions (two writes that drift apart the first time one fails), and
 * "what blocks this task?" meant scanning every task's array.
 *
 * ONE document per relationship, stored in ONE direction. The inverse is
 * rendered at read time from LINK_INVERSE below — so drift is impossible,
 * because there is only ever one row.
 */
export const LINK_TYPES = ['blocks', 'relates_to', 'duplicates', 'causes', 'clones'] as const;
export type LinkType = typeof LINK_TYPES[number];

/** How a link reads from the target's side. `relates_to` is symmetric. */
export const LINK_INVERSE: Record<LinkType, string> = {
  blocks:     'is blocked by',
  relates_to: 'relates to',
  duplicates: 'is duplicated by',
  causes:     'is caused by',
  clones:     'is cloned by',
};

export const LINK_LABEL: Record<LinkType, string> = {
  blocks:     'blocks',
  relates_to: 'relates to',
  duplicates: 'duplicates',
  causes:     'causes',
  clones:     'clones',
};

/** Filter values the API accepts, including the rendered inverse directions. */
export const LINK_FILTER_VALUES = [
  'blocks', 'blocked_by', 'relates_to', 'duplicates', 'duplicated_by',
  'causes', 'caused_by', 'clones', 'cloned_by',
] as const;

export interface ITaskLink extends Document {
  workspaceId:  mongoose.Types.ObjectId;
  sourceTaskId: mongoose.Types.ObjectId;
  targetTaskId: mongoose.Types.ObjectId;
  type: LinkType;

  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';

  isDeleted:  boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const TaskLinkSchema = new Schema<ITaskLink>(
  {
    workspaceId:  { type: Schema.Types.ObjectId, ref: 'User', required: true },
    sourceTaskId: { type: Schema.Types.ObjectId, ref: 'Task', required: true },
    targetTaskId: { type: Schema.Types.ObjectId, ref: 'Task', required: true },
    type:         { type: String, enum: LINK_TYPES, required: true },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// Reading a task's links is one query on each side, with the label flipped on
// the second set.
TaskLinkSchema.index({ sourceTaskId: 1, type: 1, isDeleted: 1 });
TaskLinkSchema.index({ targetTaskId: 1, type: 1, isDeleted: 1 });
TaskLinkSchema.index(
  { sourceTaskId: 1, targetTaskId: 1, type: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);

export default mongoose.model<ITaskLink>('TaskLink', TaskLinkSchema);
