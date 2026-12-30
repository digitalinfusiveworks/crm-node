import mongoose, { Document, Schema } from 'mongoose';

export const CAMPAIGN_STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed'] as const;
export type CampaignStatus = typeof CAMPAIGN_STATUSES[number];

/** One-time email or WhatsApp campaign to a saved-filter audience of CRM leads. Audience and consent are re-checked per recipient at send time. */
export interface IAutomationCampaign extends Document {
  workspaceId: mongoose.Types.ObjectId;
  channel: 'email' | 'whatsapp';
  name: string;
  templateId: mongoose.Types.ObjectId | null;
  audience: { statuses: string[]; sources: string[]; ownerIds: string[]; tags: string[]; createdFrom?: Date | null; createdTo?: Date | null; inactiveDays?: number | null };
  requireOptIn: boolean;
  status: CampaignStatus;
  scheduledAt?: Date | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
  leaseUntil?: Date | null;
  cursor?: mongoose.Types.ObjectId | null;
  stats: { targeted: number; sent: number; skipped: number; failed: number };
  skipReasons: Record<string, number>;
  lastError?: string | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdByName?: string | null;
  createdAt: Date;
  updatedAt: Date;
}
const S = new Schema<IAutomationCampaign>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    channel: { type: String, enum: ['email', 'whatsapp'], required: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    templateId: { type: Schema.Types.ObjectId, ref: 'AutomationTemplate', default: null },
    audience: { type: Schema.Types.Mixed, default: () => ({ statuses: [], sources: [], ownerIds: [], tags: [] }) },
    requireOptIn: { type: Boolean, default: true },
    status: { type: String, enum: CAMPAIGN_STATUSES, default: 'draft' },
    scheduledAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    leaseUntil: { type: Date, default: null },
    cursor: { type: Schema.Types.ObjectId, default: null },
    stats: { type: Schema.Types.Mixed, default: () => ({ targeted: 0, sent: 0, skipped: 0, failed: 0 }) },
    skipReasons: { type: Schema.Types.Mixed, default: () => ({}) },
    lastError: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, default: null },
    createdByName: { type: String, default: null },
  },
  { timestamps: true, minimize: false },
);
S.index({ workspaceId: 1, channel: 1, status: 1, createdAt: -1 });
S.index({ status: 1, scheduledAt: 1 });
S.index({ status: 1, leaseUntil: 1 });
export default mongoose.model<IAutomationCampaign>('AutomationCampaign', S);
