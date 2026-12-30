import mongoose, { Document, Schema } from 'mongoose';

// One row per (email, recipient). Doubles as:
//   - the send queue   — the worker (jobs/emailOutboxWorker.ts) claims 'queued' rows
//   - the email log    — owners browse it via GET /api/email-notifications/logs
//
// Content is rendered at enqueue time and stored here, so a template edited
// after an email was queued doesn't change what goes out, and the log shows
// exactly what was sent. Sensitive emails (OTP codes) store no body.
//
// Status lifecycle:
//   queued → sending → sent
//                    ↘ queued (retry with backoff) → … → failed
//   cancelled  — never sent: 'insufficient_credits', 'suppressed', 'blocked_content', etc.
//
// creditStatus tracks the workspace credit for this row:
//   free      — not chargeable (platform/system email)
//   reserved  — 1 credit held while queued/sending
//   consumed  — sent; credit used
//   released  — failed permanently; credit returned
//   blocked   — couldn't reserve (workspace out of credits) → row is 'cancelled'
export type EmailOutboxStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'cancelled';
export type EmailCreditStatus = 'free' | 'reserved' | 'consumed' | 'released' | 'blocked';

export interface IEmailOutbox extends Document {
  workspaceId?: mongoose.Types.ObjectId | null;
  category: string;
  emailType: string;
  dedupeKey?: string | null;
  financeReminderScope?: string;

  notificationId?: mongoose.Types.ObjectId | null;
  module?: string | null;
  entityId?: string | null;
  event?: string | null;

  recipientId?: mongoose.Types.ObjectId | null;
  recipientModel?: 'User' | 'TeamMember' | 'External' | null;
  toEmail: string;
  toName?: string | null;

  fromName?: string | null;
  replyTo?: string | null;
  unsubscribeUrl?: string | null;    // automation / campaign emails only: becomes the one-click List-Unsubscribe header
  subject: string;
  html?: string | null;
  text?: string | null;
  bodyRedacted: boolean;

  status: EmailOutboxStatus;
  cancelReason?: string | null;
  attempts: number;
  nextAttemptAt: Date;
  lockedAt?: Date | null;
  lastError?: string | null;

  provider?: string | null;
  providerMessageId?: string | null;
  sentAt?: Date | null;
  acceptedMessageId?: string | null; // SES said it took this email (its Send event); see services/emailSettlement.ts
  uncertainAt?: Date | null;         // SES gave no answer in time; waiting for the Send event before resending
  deliveredAt?: Date | null;         // reached the recipient's mail server
  bouncedAt?: Date | null;           // the address does not exist or refuses email
  complainedAt?: Date | null;        // the recipient marked it as spam

  creditStatus: EmailCreditStatus;

  createdAt: Date;
  updatedAt: Date;
}

const EmailOutboxSchema = new Schema<IEmailOutbox>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    category:    { type: String, required: true },
    emailType:   { type: String, required: true },
    dedupeKey:   { type: String, default: undefined },
    financeReminderScope: String,

    notificationId: { type: Schema.Types.ObjectId, ref: 'Notification', default: null },
    module:   { type: String, default: null },
    entityId: { type: String, default: null },
    event:    { type: String, default: null },

    recipientId:    { type: Schema.Types.ObjectId, default: null },
    recipientModel: { type: String, enum: ['User', 'TeamMember', 'External', null], default: null },
    toEmail: { type: String, required: true, lowercase: true, trim: true },
    toName:  { type: String, default: null },

    fromName: { type: String, default: null },
    replyTo:  { type: String, default: null },
    unsubscribeUrl: { type: String, default: null },
    subject:  { type: String, required: true },
    html:     { type: String, default: null },
    text:     { type: String, default: null },
    bodyRedacted: { type: Boolean, default: false },

    status: { type: String, enum: ['queued', 'sending', 'sent', 'failed', 'cancelled'], default: 'queued' },
    cancelReason:  { type: String, default: null },
    attempts:      { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    lockedAt:      { type: Date, default: null },
    lastError:     { type: String, default: null },

    provider:          { type: String, default: null },
    providerMessageId: { type: String, default: null },
    sentAt:            { type: Date, default: null },
    acceptedMessageId: { type: String, default: null },
    uncertainAt:       { type: Date, default: null },
    deliveredAt:       { type: Date, default: null },
    bouncedAt:         { type: Date, default: null },
    complainedAt:      { type: Date, default: null },

    creditStatus: { type: String, enum: ['free', 'reserved', 'consumed', 'released', 'blocked'], default: 'free' },
  },
  { timestamps: true }
);

// Idempotency — the same notification never emails the same person twice,
// even if the enqueue runs again. Sparse-by-partial so rows without a key
// (OTP/welcome) don't collide.
EmailOutboxSchema.index(
  { dedupeKey: 1 },
  { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } }
);
export const financeReminderIndexFields = { financeReminderScope: 1 as const };
export const financeReminderIndexOptions = {
  name: 'active_finance_reminder_scope',
  unique: true,
  partialFilterExpression: { financeReminderScope: { $type: 'string' }, status: { $in: ['queued', 'sending'] } },
};
EmailOutboxSchema.index(financeReminderIndexFields, financeReminderIndexOptions);
// Worker claim query
EmailOutboxSchema.index({ status: 1, nextAttemptAt: 1 });
// Provider events (bounce, delivery) look the row up by message id
EmailOutboxSchema.index({ providerMessageId: 1 }, { partialFilterExpression: { providerMessageId: { $type: 'string' } } });
// Owner log / usage queries
EmailOutboxSchema.index({ workspaceId: 1, createdAt: -1 });
EmailOutboxSchema.index({ workspaceId: 1, category: 1, createdAt: -1 });
// Keep the log for 180 days; the credit ledger is the long-term record.
EmailOutboxSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });

export default mongoose.model<IEmailOutbox>('EmailOutbox', EmailOutboxSchema);
