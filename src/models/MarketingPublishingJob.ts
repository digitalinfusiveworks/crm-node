import mongoose, { Document, Schema } from 'mongoose';
import { JOB_STATUSES, JobStatus, PROVIDERS, Provider } from '../config/marketing';

/**
 * The durable queue for publishing (handover §10). One row per (post target, run).
 * Same pattern as EmailOutbox / PaymentWebhookEvent in this codebase: rows are
 * claimed atomically with a LEASE, so several instances can run safely and a
 * worker that dies mid-call is reclaimed when its lease expires.
 *
 *   queued ──claim──▶ running ──ok──▶ succeeded
 *      ▲                 │
 *      └─ backoff retry ─┤── permanent error / attempts exhausted ──▶ dead (dead-letter)
 *                        └── response lost, provider MAY have accepted ──▶ uncertain
 *                              (never blindly retried — reconciled against the provider first)
 */
export interface IMarketingPublishingJob extends Document {
  workspaceId: mongoose.Types.ObjectId;
  postId: mongoose.Types.ObjectId;
  targetId: mongoose.Types.ObjectId;
  connectionId: mongoose.Types.ObjectId;
  provider: Provider;
  /** When the job becomes eligible (UTC). */
  runAt: Date;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  leaseOwner?: string | null;
  leaseUntil?: Date | null;
  /** Unique: one intended external action. Re-scheduling creates a NEW key, never reuses one. */
  idempotencyKey: string;
  /** What we hold if the provider may have accepted the request (e.g. an Instagram creation_id). */
  providerRequestRef?: string | null;
  providerPostId?: string | null;
  lastErrorCode?: string | null;
  lastErrorClass?: string | null;
  lastErrorSafe?: string | null;
  deadLetteredAt?: Date | null;
  cancelledAt?: Date | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const MarketingPublishingJobSchema = new Schema<IMarketingPublishingJob>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    postId: { type: Schema.Types.ObjectId, ref: 'MarketingPost', required: true },
    targetId: { type: Schema.Types.ObjectId, required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'MarketingConnection', required: true },
    provider: { type: String, enum: PROVIDERS, required: true },
    runAt: { type: Date, required: true },
    status: { type: String, enum: JOB_STATUSES, default: 'queued' },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    nextAttemptAt: { type: Date, required: true },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    idempotencyKey: { type: String, required: true },
    providerRequestRef: { type: String, default: null },
    providerPostId: { type: String, default: null },
    lastErrorCode: { type: String, default: null },
    lastErrorClass: { type: String, default: null },
    lastErrorSafe: { type: String, default: null },
    deadLetteredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);

MarketingPublishingJobSchema.index({ idempotencyKey: 1 }, { unique: true });
// Worker claim: due queued rows, plus running/uncertain rows whose lease lapsed.
MarketingPublishingJobSchema.index({ status: 1, nextAttemptAt: 1 });
MarketingPublishingJobSchema.index({ status: 1, leaseUntil: 1 });
MarketingPublishingJobSchema.index({ workspaceId: 1, status: 1, runAt: 1 });
MarketingPublishingJobSchema.index({ workspaceId: 1, postId: 1 });

export default mongoose.model<IMarketingPublishingJob>('MarketingPublishingJob', MarketingPublishingJobSchema);
