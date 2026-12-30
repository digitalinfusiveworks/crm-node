import mongoose, { Document, Schema } from 'mongoose';
import { GATEWAY_CODES, GatewayCode } from '../config/payments';

/**
 * Durable queue for incoming gateway webhooks (BILLING_V2_PLAN.md §8).
 *
 * Receive: verify the signature over the raw body → normalise → insert a
 * `received` row (a duplicate eventId is acknowledged and dropped) → 200.
 * jobs/webhookWorker.ts then claims rows with a LEASE, processes them, and
 * retries failures with backoff until they are `dead` (SuperAdmin alert).
 *
 * Only our NORMALISED event is stored — ids, statuses, amounts, currency,
 * dates and our references. The raw body (customer email, phone, card / VPA
 * details) is never stored. A replay re-runs the normalised event; handlers
 * re-fetch provider state where it matters.
 */
export const WEBHOOK_EVENT_STATUSES = ['received', 'processing', 'processed', 'ignored', 'failed', 'dead'] as const;
export type WebhookEventStatus = typeof WEBHOOK_EVENT_STATUSES[number];

export interface IPaymentWebhookEvent extends Document {
  gateway: GatewayCode;
  eventId: string;
  event: string;               // gateway's raw event type
  status: WebhookEventStatus;
  attempts: number;
  nextAttemptAt?: Date;
  leaseOwner?: string;
  leaseUntil?: Date;
  lastError?: string;
  normalized: any[];           // GatewayEvent[] (services/payments/types.ts)
  receivedAt: Date;
  processedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentWebhookEventSchema = new Schema<IPaymentWebhookEvent>(
  {
    gateway:       { type: String, enum: GATEWAY_CODES, required: true },
    eventId:       { type: String, required: true },
    event:         { type: String, required: true },
    status:        { type: String, enum: WEBHOOK_EVENT_STATUSES, default: 'received' },
    attempts:      { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: () => new Date() },
    leaseOwner:    String,
    leaseUntil:    Date,
    lastError:     String,
    normalized:    { type: Schema.Types.Mixed, default: () => [] },
    receivedAt:    { type: Date, default: () => new Date() },
    processedAt:   Date,
  },
  { timestamps: true }
);

PaymentWebhookEventSchema.index({ gateway: 1, eventId: 1 }, { unique: true });
PaymentWebhookEventSchema.index({ receivedAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });
PaymentWebhookEventSchema.index({ status: 1, nextAttemptAt: 1 });
PaymentWebhookEventSchema.index({ status: 1, leaseUntil: 1 });

export default mongoose.model<IPaymentWebhookEvent>('PaymentWebhookEvent', PaymentWebhookEventSchema);
