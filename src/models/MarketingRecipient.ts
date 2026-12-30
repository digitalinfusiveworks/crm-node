import mongoose, { Document, Schema } from 'mongoose';

export const RECIPIENT_STATES = ['queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled'] as const;
export type RecipientState = typeof RECIPIENT_STATES[number];

/**
 * One row per person per WhatsApp campaign — the recipient-level audit record
 * (handover §10). The consent snapshot is copied in at validation time so the
 * proof of *why* we were allowed to message them survives later changes.
 */
export interface IMarketingRecipient extends Document {
  workspaceId: mongoose.Types.ObjectId;
  campaignId: mongoose.Types.ObjectId;
  contactId?: mongoose.Types.ObjectId | null;
  phoneKey: string;
  /** True when the template was a MARKETING one — only these count toward the frequency cap. */
  promotional: boolean;
  consentSnapshot: { status: string; scope: string; source: string; capturedAt?: Date | null; policyVersion: string };
  variables: Record<string, string>;
  status: RecipientState;
  attempts: number;
  leaseUntil?: Date | null;
  idempotencyKey: string;
  providerMessageId?: string | null;
  sentAt?: Date | null;
  deliveredAt?: Date | null;
  readAt?: Date | null;
  failedAt?: Date | null;
  repliedAt?: Date | null;
  errorCode?: string | null;
  errorMessageSafe?: string | null;
  createdAt: Date;
  updatedAt: Date;
}
const MarketingRecipientSchema = new Schema<IMarketingRecipient>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    campaignId: { type: Schema.Types.ObjectId, ref: 'MarketingWhatsAppCampaign', required: true },
    contactId: { type: Schema.Types.ObjectId, default: null },
    phoneKey: { type: String, required: true },
    promotional: { type: Boolean, default: true },
    consentSnapshot: {
      status: String, scope: String, source: String, capturedAt: { type: Date, default: null }, policyVersion: String,
    },
    variables: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: RECIPIENT_STATES, default: 'queued' },
    attempts: { type: Number, default: 0 },
    leaseUntil: { type: Date, default: null },
    idempotencyKey: { type: String, required: true },
    providerMessageId: { type: String, default: null },
    sentAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    repliedAt: { type: Date, default: null },
    errorCode: { type: String, default: null },
    errorMessageSafe: { type: String, default: null },
  },
  { timestamps: true },
);
// One send per phone per campaign, even if validation or the worker runs twice.
MarketingRecipientSchema.index({ campaignId: 1, phoneKey: 1 }, { unique: true });
MarketingRecipientSchema.index({ idempotencyKey: 1 }, { unique: true });
MarketingRecipientSchema.index({ workspaceId: 1, campaignId: 1, status: 1 });
MarketingRecipientSchema.index({ status: 1, leaseUntil: 1 });
MarketingRecipientSchema.index({ providerMessageId: 1 }, { sparse: true });
// Frequency-cap lookups: "when did we last promote to this number?"
MarketingRecipientSchema.index({ workspaceId: 1, promotional: 1, phoneKey: 1, sentAt: -1 });
export default mongoose.model<IMarketingRecipient>('MarketingRecipient', MarketingRecipientSchema);
