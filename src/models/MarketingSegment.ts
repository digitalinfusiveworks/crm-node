import mongoose, { Document, Schema } from 'mongoose';

export interface IMarketingSegment extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  nameKey: string;
  description?: string;
  type: 'static' | 'dynamic';
  /** Dynamic: validated filter definition (see services/marketing/segmentEngine.ts). */
  filter?: Record<string, any> | null;
  /** Static: explicit members (capped by LIMITS.SEGMENT_STATIC_MAX). */
  contactIds: mongoose.Types.ObjectId[];
  refreshMode: 'manual' | 'auto';
  cachedCount: number;
  countedAt?: Date | null;
  version: number;
  ownerId?: mongoose.Types.ObjectId | null;
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}
const MarketingSegmentSchema = new Schema<IMarketingSegment>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    nameKey: { type: String, required: true },
    description: { type: String, default: '' },
    type: { type: String, enum: ['static', 'dynamic'], default: 'dynamic' },
    filter: { type: Schema.Types.Mixed, default: null },
    contactIds: { type: [Schema.Types.ObjectId], default: [] },
    refreshMode: { type: String, enum: ['manual', 'auto'], default: 'auto' },
    cachedCount: { type: Number, default: 0 },
    countedAt: { type: Date, default: null },
    version: { type: Number, default: 1 },
    ownerId: { type: Schema.Types.ObjectId, default: null },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true },
);
MarketingSegmentSchema.index({ workspaceId: 1, nameKey: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } });
MarketingSegmentSchema.index({ workspaceId: 1, isDeleted: 1, updatedAt: -1 });
export default mongoose.model<IMarketingSegment>('MarketingSegment', MarketingSegmentSchema);
