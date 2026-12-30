import mongoose, { Document, Schema } from 'mongoose';

export const NOTE_COLORS = ['default', 'yellow', 'green', 'blue', 'pink', 'purple'] as const;

/** A private, personal note. Only its owner ever reads it (not even the workspace owner). */
export interface INote extends Document {
  workspaceId: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  ownerModel: 'User' | 'TeamMember';
  title: string;
  contentHtml: string;
  plainText: string;
  tags: string[];
  color: (typeof NOTE_COLORS)[number];
  pinned: boolean;
  archived: boolean;
  isDeleted: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const NoteSchema = new Schema<INote>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ownerId: { type: Schema.Types.ObjectId, required: true },
    ownerModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    title: { type: String, trim: true, maxlength: 200, default: '' },
    contentHtml: { type: String, default: '' },
    plainText: { type: String, default: '' },
    tags: { type: [{ type: String, maxlength: 30 }], default: [] },
    color: { type: String, enum: NOTE_COLORS, default: 'default' },
    pinned: { type: Boolean, default: false },
    archived: { type: Boolean, default: false },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

NoteSchema.index({ workspaceId: 1, ownerId: 1, isDeleted: 1, archived: 1, pinned: -1, updatedAt: -1 });
NoteSchema.index({ workspaceId: 1, ownerId: 1, tags: 1 });

export default mongoose.model<INote>('Note', NoteSchema);
