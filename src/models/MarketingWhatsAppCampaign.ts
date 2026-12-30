import mongoose, { Document, Schema } from 'mongoose';

export const WA_CAMPAIGN_STATUSES = ['draft', 'validated', 'scheduled', 'sending', 'paused', 'completed', 'cancelled', 'failed'] as const;
export type WaCampaignStatus = typeof WA_CAMPAIGN_STATUSES[number];

export interface IWaVariableBinding { name: string; type: 'static' | 'contactField'; value: string }

export interface IMarketingWhatsAppCampaign extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  connectionId: mongoose.Types.ObjectId;
  templateId: mongoose.Types.ObjectId;
  /** Snapshot: the template can be edited or paused at the provider after the campaign is built. */
  templateName: string;
  templateLanguage: string;
  templateCategory: string;
  variableMap: IWaVariableBinding[];
  segmentId: mongoose.Types.ObjectId;
  marketingCampaignId?: mongoose.Types.ObjectId | null;
  status: WaCampaignStatus;
  scheduledAt?: Date | null;
  timezone: string;
  consentPolicyVersion: string;
  counts: {
    audience: number; eligible: number; excluded: number;
    queued: number; sent: number; delivered: number; read: number; failed: number; replied: number; optedOut: number;
  };
  exclusions: { noConsent: number; optedOut: number; invalidNumber: number; duplicate: number; frequencyCap: number; scopeMismatch: number; missingVariables: number };
  /** Messages per minute ceiling for this campaign. */
  ratePerMinute: number;
  costEstimate?: { currency: string; perMessageMinor: number | null; totalMinor: number | null; note: string } | null;
  /** Hash of (template, audience ids, variables). Scheduling is refused if validation is stale. */
  validationFingerprint?: string | null;
  validatedAt?: Date | null;
  /** The sender does nothing for this campaign before this time (set from a provider's Retry-After). */
  resumeAt?: Date | null;
  pausedReason?: string | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
  version: number;
  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}
const z = { type: Number, default: 0 };
// A sub-schema, because a field literally named `type` inside an inline object is read by Mongoose as the schema type.
const VariableBindingSchema = new Schema(
  { name: { type: String, required: true }, type: { type: String, enum: ['static', 'contactField'], required: true }, value: { type: String, default: '' } },
  { _id: false },
);
const MarketingWhatsAppCampaignSchema = new Schema<IMarketingWhatsAppCampaign>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    connectionId: { type: Schema.Types.ObjectId, ref: 'MarketingConnection', required: true },
    templateId: { type: Schema.Types.ObjectId, ref: 'MarketingWhatsAppTemplate', required: true },
    templateName: { type: String, required: true },
    templateLanguage: { type: String, required: true },
    templateCategory: { type: String, default: 'UNKNOWN' },
    variableMap: { type: [VariableBindingSchema], default: [] },
    segmentId: { type: Schema.Types.ObjectId, ref: 'MarketingSegment', required: true },
    marketingCampaignId: { type: Schema.Types.ObjectId, default: null },
    status: { type: String, enum: WA_CAMPAIGN_STATUSES, default: 'draft' },
    scheduledAt: { type: Date, default: null },
    timezone: { type: String, default: 'UTC' },
    consentPolicyVersion: { type: String, default: 'v1' },
    counts: { audience: z, eligible: z, excluded: z, queued: z, sent: z, delivered: z, read: z, failed: z, replied: z, optedOut: z },
    exclusions: { noConsent: z, optedOut: z, invalidNumber: z, duplicate: z, frequencyCap: z, scopeMismatch: z, missingVariables: z },
    ratePerMinute: { type: Number, default: 60 },
    costEstimate: { type: Schema.Types.Mixed, default: null },
    validationFingerprint: { type: String, default: null },
    validatedAt: { type: Date, default: null },
    resumeAt: { type: Date, default: null },
    pausedReason: { type: String, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    version: { type: Number, default: 1 },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true },
);
MarketingWhatsAppCampaignSchema.index({ workspaceId: 1, isDeleted: 1, createdAt: -1 });
MarketingWhatsAppCampaignSchema.index({ status: 1, scheduledAt: 1 });
export default mongoose.model<IMarketingWhatsAppCampaign>('MarketingWhatsAppCampaign', MarketingWhatsAppCampaignSchema);
