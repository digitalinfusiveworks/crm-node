import mongoose, { Document, Schema } from 'mongoose';

/** Per-workspace, per-month usage counter. Updated with an atomic $inc so concurrent requests can't overshoot a quota. */
export interface IMarketingUsage extends Document {
  workspaceId: mongoose.Types.ObjectId;
  feature: 'ai' | 'whatsapp';
  periodKey: string; // YYYY-MM
  count: number;
  inputTokens: number;
  outputTokens: number;
  updatedAt: Date;
}
const MarketingUsageSchema = new Schema<IMarketingUsage>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    feature: { type: String, enum: ['ai', 'whatsapp'], required: true },
    periodKey: { type: String, required: true },
    count: { type: Number, default: 0 },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: false, updatedAt: true } },
);
MarketingUsageSchema.index({ workspaceId: 1, feature: 1, periodKey: 1 }, { unique: true });
export default mongoose.model<IMarketingUsage>('MarketingUsage', MarketingUsageSchema);
