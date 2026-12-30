import mongoose, { Document, Schema, Types } from 'mongoose';

// Outbox of billing events to forward to the Cubigent Partner (affiliate)
// service. Written in the same request that records the payment, sent by
// services/partnerBillingService.ts, retried by jobs/partnerBillingRetry.ts.
//
//   pending  — not sent yet (or waiting for the workspace's referral to be attributed)
//   sent     — partner service answered 200
//   skipped  — workspace has no affiliate referral; nothing to send
//   failed   — gave up after MAX attempts (visible for manual follow-up)
export interface IPartnerBillingOutbox extends Document {
  eventId: string;                 // stable id, sent as the partner webhook event id
  workspaceId: Types.ObjectId;
  type: string;                    // invoice.paid | payment.refunded | chargeback.created | subscription.created | subscription.cancelled
  data: Record<string, unknown>;
  status: 'pending' | 'sent' | 'skipped' | 'failed';
  attempts: number;
  lastError?: string;
  nextAttemptAt: Date;
  sentAt?: Date;
  response?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const PartnerBillingOutboxSchema = new Schema<IPartnerBillingOutbox>(
  {
    eventId:       { type: String, required: true, unique: true },
    workspaceId:   { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type:          { type: String, required: true },
    data:          { type: Schema.Types.Mixed, required: true },
    status:        { type: String, enum: ['pending', 'sent', 'skipped', 'failed'], default: 'pending' },
    attempts:      { type: Number, default: 0 },
    lastError:     String,
    nextAttemptAt: { type: Date, default: Date.now },
    sentAt:        Date,
    response:      Schema.Types.Mixed,
  },
  { timestamps: true }
);

PartnerBillingOutboxSchema.index({ status: 1, nextAttemptAt: 1 });
PartnerBillingOutboxSchema.index({ workspaceId: 1, createdAt: 1 });

export default mongoose.model<IPartnerBillingOutbox>('PartnerBillingOutbox', PartnerBillingOutboxSchema);
