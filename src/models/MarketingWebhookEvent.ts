import mongoose, { Document, Schema } from 'mongoose';

/**
 * Durable inbox for provider webhooks (handover §6.3). Same shape as
 * PaymentWebhookEvent: verify the signature over the RAW body → store a
 * NORMALISED event (never the raw payload — it carries personal data) under a
 * unique key → answer 200 → a worker claims and processes it with a lease.
 */
export interface IMarketingWebhookEvent extends Document {
  provider: string;
  /** Hash of the delivery's identifying content. Unique with `provider` → duplicate deliveries are dropped. */
  eventKey: string;
  objectType: string;
  status: 'received' | 'processing' | 'processed' | 'ignored' | 'failed' | 'dead';
  attempts: number;
  nextAttemptAt: Date;
  leaseUntil?: Date | null;
  normalized: any[];
  lastError?: string | null;
  receivedAt: Date;
  processedAt?: Date | null;
}
const MarketingWebhookEventSchema = new Schema<IMarketingWebhookEvent>(
  {
    provider: { type: String, required: true },
    eventKey: { type: String, required: true },
    objectType: { type: String, default: '' },
    status: { type: String, enum: ['received', 'processing', 'processed', 'ignored', 'failed', 'dead'], default: 'received' },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    leaseUntil: { type: Date, default: null },
    normalized: { type: Schema.Types.Mixed, default: () => [] },
    lastError: { type: String, default: null },
    receivedAt: { type: Date, default: Date.now },
    processedAt: { type: Date, default: null },
  },
  { timestamps: false },
);
MarketingWebhookEventSchema.index({ provider: 1, eventKey: 1 }, { unique: true });
MarketingWebhookEventSchema.index({ status: 1, nextAttemptAt: 1 });
MarketingWebhookEventSchema.index({ status: 1, leaseUntil: 1 });
MarketingWebhookEventSchema.index({ receivedAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export default mongoose.model<IMarketingWebhookEvent>('MarketingWebhookEvent', MarketingWebhookEventSchema);
