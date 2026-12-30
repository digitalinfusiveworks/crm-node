import mongoose, { Document, Schema } from 'mongoose';
import { LIMITS } from '../config/marketing';

/** Idempotency-Key ledger (handover §6.1): a retried publish/send replays its first answer instead of acting twice. */
export interface IMarketingIdempotency extends Document {
  workspaceId: mongoose.Types.ObjectId;
  key: string;
  route: string;
  requestHash: string;
  state: 'in_progress' | 'completed';
  responseStatus?: number;
  responseBody?: any;
  createdAt: Date;
}
const MarketingIdempotencySchema = new Schema<IMarketingIdempotency>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    key: { type: String, required: true },
    route: { type: String, required: true },
    requestHash: { type: String, required: true },
    state: { type: String, enum: ['in_progress', 'completed'], default: 'in_progress' },
    responseStatus: Number,
    responseBody: Schema.Types.Mixed,
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
MarketingIdempotencySchema.index({ workspaceId: 1, route: 1, key: 1 }, { unique: true });
MarketingIdempotencySchema.index({ createdAt: 1 }, { expireAfterSeconds: LIMITS.IDEMPOTENCY_TTL_SECONDS });

export default mongoose.model<IMarketingIdempotency>('MarketingIdempotency', MarketingIdempotencySchema);
