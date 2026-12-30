import mongoose, { Document, Schema } from 'mongoose';

/**
 * Written BEFORE the provider call (outcome 'started') and finished after it.
 * If the process dies in between, the row stays 'started' — which is exactly the
 * signal that tells the reconciler "the provider may have accepted this".
 */
export interface IMarketingPublishingAttempt extends Document {
  workspaceId: mongoose.Types.ObjectId;
  jobId: mongoose.Types.ObjectId;
  attemptNo: number;
  startedAt: Date;
  finishedAt?: Date | null;
  outcome: 'started' | 'success' | 'transient_error' | 'permanent_error' | 'uncertain' | 'cancelled';
  safeErrorCode?: string | null;
  errorClass?: string | null;
  httpStatus?: number | null;
  correlationId: string;
  providerRef?: string | null;
}

const MarketingPublishingAttemptSchema = new Schema<IMarketingPublishingAttempt>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    jobId: { type: Schema.Types.ObjectId, ref: 'MarketingPublishingJob', required: true },
    attemptNo: { type: Number, required: true },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    outcome: { type: String, enum: ['started', 'success', 'transient_error', 'permanent_error', 'uncertain', 'cancelled'], default: 'started' },
    safeErrorCode: { type: String, default: null },
    errorClass: { type: String, default: null },
    httpStatus: { type: Number, default: null },
    correlationId: { type: String, required: true },
    providerRef: { type: String, default: null },
  },
  { versionKey: false },
);
MarketingPublishingAttemptSchema.index({ jobId: 1, attemptNo: 1 }, { unique: true });
MarketingPublishingAttemptSchema.index({ workspaceId: 1, startedAt: -1 });

export default mongoose.model<IMarketingPublishingAttempt>('MarketingPublishingAttempt', MarketingPublishingAttemptSchema);
