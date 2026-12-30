import mongoose, { Document, Schema } from 'mongoose';

/** Append-only log of who did what in the SEO module (spec §21). */
export interface ISeoActivity extends Document {
  actorId?: mongoose.Types.ObjectId;
  actorName: string;
  actorType: 'superadmin' | 'staff' | 'system';
  action: string;
  entityType: 'audit' | 'issue' | 'template' | 'rule' | 'schedule' | 'settings' | 'page' | 'job';
  entityId?: string;
  publicPageId?: mongoose.Types.ObjectId;
  summary: string;
  meta?: Record<string, any>;
  createdAt: Date;
}

const SeoActivitySchema = new Schema<ISeoActivity>(
  {
    actorId: { type: Schema.Types.ObjectId },
    actorName: { type: String, default: 'System' },
    actorType: { type: String, enum: ['superadmin', 'staff', 'system'], default: 'system' },
    action: { type: String, required: true, index: true },
    entityType: { type: String, required: true },
    entityId: { type: String },
    publicPageId: { type: Schema.Types.ObjectId, index: true },
    summary: { type: String, default: '', maxlength: 500 },
    meta: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false }
);
SeoActivitySchema.index({ createdAt: -1 });
SeoActivitySchema.index({ entityType: 1, entityId: 1, createdAt: -1 });

export default mongoose.model<ISeoActivity>('SeoActivity', SeoActivitySchema);
