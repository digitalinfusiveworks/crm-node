import mongoose, { Document, Schema } from 'mongoose';

export const TODO_PRIORITIES = ['none', 'low', 'medium', 'high'] as const;

/** A private, personal to-do. Only its owner ever reads it (not even the workspace owner). */
export interface ITodo extends Document {
  workspaceId: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  ownerModel: 'User' | 'TeamMember';
  title: string;
  details?: string;
  done: boolean;
  doneAt?: Date | null;
  priority: (typeof TODO_PRIORITIES)[number];
  dueDateKey?: string | null;
  remindAt?: Date | null;
  reminderSentAt?: Date | null;
  order: string;
  noteId?: mongoose.Types.ObjectId | null;
  emailReminder: boolean;
  isDeleted: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const TodoSchema = new Schema<ITodo>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ownerId: { type: Schema.Types.ObjectId, required: true },
    ownerModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    details: { type: String, maxlength: 2000, default: '' },
    done: { type: Boolean, default: false },
    doneAt: { type: Date, default: null },
    priority: { type: String, enum: TODO_PRIORITIES, default: 'none' },
    dueDateKey: { type: String, default: null },
    remindAt: { type: Date, default: null },
    reminderSentAt: { type: Date, default: null },
    order: { type: String, required: true },
    noteId: { type: Schema.Types.ObjectId, ref: 'Note', default: null },
    emailReminder: { type: Boolean, default: false },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

TodoSchema.index({ workspaceId: 1, ownerId: 1, isDeleted: 1, done: 1, order: 1 });
TodoSchema.index({ workspaceId: 1, ownerId: 1, dueDateKey: 1 });
TodoSchema.index({ remindAt: 1, reminderSentAt: 1 }, { partialFilterExpression: { done: false, isDeleted: false } });

export default mongoose.model<ITodo>('Todo', TodoSchema);
