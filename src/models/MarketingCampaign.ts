import mongoose, { Document, Schema } from 'mongoose';

export const CAMPAIGN_STATUSES = ['draft', 'scheduled', 'active', 'paused', 'completed', 'archived'] as const;
export type CampaignStatus = typeof CAMPAIGN_STATUSES[number];
export const CAMPAIGN_OBJECTIVES = ['awareness', 'engagement', 'leads', 'conversions', 'retention'] as const;

/** A cross-channel marketing campaign (posts, WhatsApp sends and links share its id and UTM defaults). */
export interface IMarketingCampaign extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  nameKey: string;
  objective: typeof CAMPAIGN_OBJECTIVES[number];
  description?: string;
  channels: string[];
  audienceId?: mongoose.Types.ObjectId | null;
  status: CampaignStatus;
  startDate?: Date | null;
  endDate?: Date | null;
  timezone: string;
  budget?: { amountMinor: number; currency: string; spentMinor: number } | null;
  utm: { source?: string; medium?: string; campaign?: string; content?: string; term?: string };
  tags: string[];
  ownerId?: mongoose.Types.ObjectId | null;
  ownerModel?: 'User' | 'TeamMember' | null;
  version: number;
  isDeleted: boolean;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}
const MarketingCampaignSchema = new Schema<IMarketingCampaign>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    nameKey: { type: String, required: true },
    objective: { type: String, enum: CAMPAIGN_OBJECTIVES, default: 'awareness' },
    description: { type: String, default: '' },
    channels: { type: [String], default: [] },
    audienceId: { type: Schema.Types.ObjectId, ref: 'MarketingSegment', default: null },
    status: { type: String, enum: CAMPAIGN_STATUSES, default: 'draft' },
    startDate: { type: Date, default: null },
    endDate: { type: Date, default: null },
    timezone: { type: String, default: 'UTC' },
    budget: { type: { amountMinor: Number, currency: String, spentMinor: { type: Number, default: 0 }, _id: false }, default: null },
    utm: { source: String, medium: String, campaign: String, content: String, term: String },
    tags: { type: [String], default: [] },
    ownerId: { type: Schema.Types.ObjectId, default: null },
    ownerModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    version: { type: Number, default: 1 },
    isDeleted: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true },
);
MarketingCampaignSchema.index({ workspaceId: 1, nameKey: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } });
MarketingCampaignSchema.index({ workspaceId: 1, status: 1, createdAt: -1 });
export default mongoose.model<IMarketingCampaign>('MarketingCampaign', MarketingCampaignSchema);
