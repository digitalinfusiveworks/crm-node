import mongoose, { Document, Schema } from 'mongoose';

export const COMM_STATUSES = ['queued', 'sending', 'sent', 'delivered', 'read', 'replied', 'failed', 'skipped', 'uncertain', 'received'] as const;
export type CommStatus = typeof COMM_STATUSES[number];

/**
 * Every message the module sends or receives, against the CRM lead/deal it belongs to ("communication timeline").
 *
 * `dedupeKey` is unique: it is how a retried step, a redelivered event or a double click can never message the same
 * person twice. For WhatsApp the row is written as `sending` BEFORE the provider call; if the process dies in
 * between, the row stays `sending`, and a retry sees it and reports `uncertain` instead of sending again.
 *
 * Delivered / read / clicked / replied are kept as separate facts (a delivered message is not a response).
 */
export interface IAutomationCommLog extends Document {
  workspaceId: mongoose.Types.ObjectId;
  leadId?: mongoose.Types.ObjectId | null;
  dealId?: mongoose.Types.ObjectId | null;
  recordName?: string;
  executionId?: mongoose.Types.ObjectId | null;
  workflowId?: mongoose.Types.ObjectId | null;
  workflowName?: string | null;
  campaignId?: mongoose.Types.ObjectId | null;
  campaignName?: string | null;
  stepId?: string | null;
  channel: 'email' | 'whatsapp';
  direction: 'out' | 'in';
  templateId?: mongoose.Types.ObjectId | null;
  templateName?: string | null;
  recipient?: string | null;
  subject?: string | null;
  preview?: string | null;
  status: CommStatus;
  skipReason?: string | null;
  dedupeKey?: string | null;
  providerMessageId?: string | null;
  emailOutboxId?: mongoose.Types.ObjectId | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  retryCount: number;
  scheduledAt?: Date | null;
  sentAt?: Date | null;
  deliveredAt?: Date | null;
  readAt?: Date | null;
  repliedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
const S = new Schema<IAutomationCommLog>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    leadId: { type: Schema.Types.ObjectId, default: null },
    dealId: { type: Schema.Types.ObjectId, default: null },
    recordName: { type: String, default: '' },
    executionId: { type: Schema.Types.ObjectId, default: null },
    workflowId: { type: Schema.Types.ObjectId, default: null },
    workflowName: { type: String, default: null },
    campaignId: { type: Schema.Types.ObjectId, default: null },
    campaignName: { type: String, default: null },
    stepId: { type: String, default: null },
    channel: { type: String, enum: ['email', 'whatsapp'], required: true },
    direction: { type: String, enum: ['out', 'in'], default: 'out' },
    templateId: { type: Schema.Types.ObjectId, default: null },
    templateName: { type: String, default: null },
    recipient: { type: String, default: null },
    subject: { type: String, default: null },
    preview: { type: String, default: null, maxlength: 400 },
    status: { type: String, enum: COMM_STATUSES, default: 'queued' },
    skipReason: { type: String, default: null },
    dedupeKey: { type: String, default: null },
    providerMessageId: { type: String, default: null },
    emailOutboxId: { type: Schema.Types.ObjectId, default: null },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null, maxlength: 500 },
    retryCount: { type: Number, default: 0 },
    scheduledAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
    repliedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
S.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
S.index({ workspaceId: 1, createdAt: -1 });
S.index({ workspaceId: 1, leadId: 1, createdAt: -1 });
S.index({ workspaceId: 1, dealId: 1, createdAt: -1 });
S.index({ workspaceId: 1, providerMessageId: 1 });
S.index({ emailOutboxId: 1 });
S.index({ workspaceId: 1, channel: 1, direction: 1, recipient: 1, createdAt: -1 });
S.index({ workspaceId: 1, campaignId: 1 });
S.index({ workspaceId: 1, workflowId: 1, createdAt: -1 });
export default mongoose.model<IAutomationCommLog>('AutomationCommLog', S);
