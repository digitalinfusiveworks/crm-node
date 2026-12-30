import mongoose, { Document, Schema } from 'mongoose';

export type InternalLinkRuleStatus = 'active' | 'paused' | 'archived';

export interface IInternalLinkRule extends Document {
  anchorText: string; // as entered — display casing
  anchorTextNormalized: string; // lowercased, whitespace-collapsed — used for conflict/duplicate checks
  targetUrl: string; // normalized path, e.g. "/crm"
  priority: number; // higher = preferred when otherwise tied (default 10)
  status: InternalLinkRuleStatus;
  maxLinksPerBlog: number; // default 1 — see guide § 6, § 15
  opportunitiesCount: number; // denormalized counter, updated on scan/add/reject/skip
  addedCount: number; // denormalized counter of approved (added) opportunities
  createdBy: mongoose.Types.ObjectId; // ref SuperAdmin
  createdAt: Date;
  updatedAt: Date;
}

const InternalLinkRuleSchema = new Schema<IInternalLinkRule>(
  {
    anchorText: { type: String, required: true, trim: true },
    anchorTextNormalized: { type: String, required: true, index: true },
    targetUrl: { type: String, required: true, trim: true },
    priority: { type: Number, default: 10 },
    status: { type: String, enum: ['active', 'paused', 'archived'], default: 'active', index: true },
    maxLinksPerBlog: { type: Number, default: 1, min: 1 },
    opportunitiesCount: { type: Number, default: 0 },
    addedCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
  },
  { timestamps: true }
);

export default mongoose.model<IInternalLinkRule>('InternalLinkRule', InternalLinkRuleSchema);
