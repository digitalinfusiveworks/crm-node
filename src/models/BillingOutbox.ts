import mongoose, { Document, Schema } from 'mongoose';

/**
 * Side effects of a committed payment (BILLING_V2_PLAN.md §7): rendering the
 * invoice PDF to S3 and owner notifications. Rows are written INSIDE the
 * finalizePayment() transaction, so a crash can never lose them, and each is
 * retried on its own by jobs/billingOutboxWorker.ts. `dedupeKey` makes a
 * replayed payment unable to queue the same work twice.
 *
 * (Cubigent Partner events have their own outbox: PartnerBillingOutbox.)
 */
export const BILLING_OUTBOX_TYPES = ['invoice_pdf', 'notify_owner', 'refresh_cache'] as const;
export type BillingOutboxType = typeof BILLING_OUTBOX_TYPES[number];

export interface IBillingOutbox extends Document {
  type: BillingOutboxType;
  dedupeKey: string;
  workspaceId?: mongoose.Types.ObjectId;
  payload: Record<string, any>;
  status: 'pending' | 'processing' | 'done' | 'dead';
  attempts: number;
  nextAttemptAt: Date;
  leaseUntil?: Date;
  lastError?: string;
  doneAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const BillingOutboxSchema = new Schema<IBillingOutbox>(
  {
    type:          { type: String, enum: BILLING_OUTBOX_TYPES, required: true },
    dedupeKey:     { type: String, required: true, unique: true },
    workspaceId:   { type: Schema.Types.ObjectId, ref: 'User' },
    payload:       { type: Schema.Types.Mixed, default: {} },
    status:        { type: String, enum: ['pending', 'processing', 'done', 'dead'], default: 'pending' },
    attempts:      { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: () => new Date() },
    leaseUntil:    Date,
    lastError:     String,
    doneAt:        Date,
  },
  { timestamps: true }
);

BillingOutboxSchema.index({ status: 1, nextAttemptAt: 1 });
BillingOutboxSchema.index({ doneAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

export default mongoose.model<IBillingOutbox>('BillingOutbox', BillingOutboxSchema);
