import mongoose, { Document, Schema } from 'mongoose';

/** Who changed what and when (before/after) for every crawler-policy and AI-file change. Append-only. */
export interface ISeoVisibilityAudit extends Document {
  action: 'draft.save' | 'draft.discard' | 'publish' | 'rollback' | 'regenerate' | 'regenerate.failed';
  actorId?: mongoose.Types.ObjectId;
  actorName?: string;
  before?: unknown;
  after?: unknown;
  note?: string;
  version?: number;
  createdAt: Date;
}

const SeoVisibilityAuditSchema = new Schema<ISeoVisibilityAudit>(
  {
    action: { type: String, required: true, index: true },
    actorId: { type: Schema.Types.ObjectId },
    actorName: String,
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,
    note: { type: String, maxlength: 500 },
    version: Number,
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false }
);
SeoVisibilityAuditSchema.index({ createdAt: -1 });

export default mongoose.model<ISeoVisibilityAudit>('SeoVisibilityAudit', SeoVisibilityAuditSchema);
