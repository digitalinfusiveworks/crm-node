import mongoose, { Document, Schema } from 'mongoose';

export type BlogRevisionAction = 'created' | 'updated' | 'status_changed' | 'deleted';

export interface IBlogRevisionChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface IBlogPostRevision extends Document {
  post: mongoose.Types.ObjectId;
  changedBy: mongoose.Types.ObjectId; // SuperAdmin who made the edit
  action: BlogRevisionAction;
  changes: IBlogRevisionChange[]; // empty for 'created'
  createdAt: Date; // when the change happened — this IS the "time" the user asked to record
}

const BlogRevisionChangeSchema = new Schema<IBlogRevisionChange>(
  {
    field: { type: String, required: true },
    from: { type: Schema.Types.Mixed },
    to: { type: Schema.Types.Mixed },
  },
  { _id: false }
);

const BlogPostRevisionSchema = new Schema<IBlogPostRevision>(
  {
    post: { type: Schema.Types.ObjectId, ref: 'BlogPost', required: true, index: true },
    changedBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
    action: { type: String, enum: ['created', 'updated', 'status_changed', 'deleted'], default: 'updated' },
    changes: { type: [BlogRevisionChangeSchema], default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

BlogPostRevisionSchema.index({ post: 1, createdAt: -1 });

export default mongoose.model<IBlogPostRevision>('BlogPostRevision', BlogPostRevisionSchema);