import mongoose, { Document, Schema } from 'mongoose';

/**
 * Daily metrics (handover §12). RAW provider values and the field they came from
 * are stored next to each other, so a normalised number can always be traced back
 * and incomparable metrics are never silently merged.
 */
export interface IMarketingMetricDaily extends Document {
  workspaceId: mongoose.Types.ObjectId;
  connectionId?: mongoose.Types.ObjectId | null;
  provider: string;
  entityType: 'account' | 'post';
  entityId: string;
  /** YYYY-MM-DD in UTC — the metric day as the provider reports it. */
  metricDate: string;
  metrics: Record<string, number>;
  /** normalised metric name → the provider's original field name. */
  sources: Record<string, string>;
  apiVersion?: string | null;
  fetchedAt: Date;
}
const MarketingMetricDailySchema = new Schema<IMarketingMetricDaily>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    connectionId: { type: Schema.Types.ObjectId, default: null },
    provider: { type: String, required: true },
    entityType: { type: String, enum: ['account', 'post'], required: true },
    entityId: { type: String, required: true },
    metricDate: { type: String, required: true },
    metrics: { type: Schema.Types.Mixed, default: {} },
    sources: { type: Schema.Types.Mixed, default: {} },
    apiVersion: { type: String, default: null },
    fetchedAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);
MarketingMetricDailySchema.index({ workspaceId: 1, provider: 1, entityType: 1, entityId: 1, metricDate: 1 }, { unique: true });
MarketingMetricDailySchema.index({ workspaceId: 1, metricDate: 1 });
export default mongoose.model<IMarketingMetricDaily>('MarketingMetricDaily', MarketingMetricDailySchema);
