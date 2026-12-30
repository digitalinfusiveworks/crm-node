import mongoose, { Document, Schema } from 'mongoose';
import {
  CONTENT_TYPES, ContentType, POST_STATUSES, PostStatus, PROVIDERS, Provider, TARGET_STATUSES, TargetStatus,
} from '../config/marketing';

/**
 * A post and the channels it goes to (handover §9 `marketing_posts`).
 *
 * `status` is the post's lifecycle (config/marketing.ts › POST_STATUSES, rules in
 * services/marketing/postRules.ts). Each target has its OWN status because one
 * channel can succeed while another fails — the post then ends `partially_published`
 * and only the failed target is retried.
 */
export interface IPostTarget {
  _id: mongoose.Types.ObjectId;
  connectionId: mongoose.Types.ObjectId;
  provider: Provider;
  caption: string;
  hashtags: string[];
  mediaIds: mongoose.Types.ObjectId[];
  altTexts: string[];
  providerOptions: Record<string, any>;
  status: TargetStatus;
  jobId?: mongoose.Types.ObjectId | null;
  providerPostId?: string | null;
  providerPostUrl?: string | null;
  publishedAt?: Date | null;
  errorCode?: string | null;
  errorMessageSafe?: string | null;
}

export interface IPostHistoryEntry {
  at: Date;
  action: string;
  from?: string | null;
  to?: string | null;
  actorId?: mongoose.Types.ObjectId | null;
  actorModel?: 'User' | 'TeamMember' | 'System' | null;
  note?: string | null;
}

export interface IMarketingPost extends Document {
  workspaceId: mongoose.Types.ObjectId;
  title: string;
  contentType: ContentType;
  campaignId?: mongoose.Types.ObjectId | null;
  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  ownerId?: mongoose.Types.ObjectId | null;
  ownerModel?: 'User' | 'TeamMember' | null;
  status: PostStatus;
  /** UTC. Rendered in `timezone`. */
  scheduledAt?: Date | null;
  timezone: string;
  targets: IPostTarget[];
  approval: {
    required: boolean;
    requestedAt?: Date | null;
    requestedBy?: mongoose.Types.ObjectId | null;
    approvedBy?: mongoose.Types.ObjectId | null;
    approvedAt?: Date | null;
    rejectedReason?: string | null;
  };
  utm: { enabled: boolean; source?: string; medium?: string; campaign?: string; content?: string; term?: string };
  /** True when any caption started life as AI output — kept so "reviewed before publishing" is auditable. */
  aiAssisted: boolean;
  history: IPostHistoryEntry[];
  /** Optimistic-lock counter: PATCH must send the version it read. */
  version: number;
  isDeleted: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const TargetSchema = new Schema<IPostTarget>(
  {
    connectionId: { type: Schema.Types.ObjectId, ref: 'MarketingConnection', required: true },
    provider: { type: String, enum: PROVIDERS, required: true },
    caption: { type: String, default: '' },
    hashtags: { type: [String], default: [] },
    mediaIds: { type: [Schema.Types.ObjectId], default: [] },
    altTexts: { type: [String], default: [] },
    providerOptions: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: TARGET_STATUSES, default: 'pending' },
    jobId: { type: Schema.Types.ObjectId, default: null },
    providerPostId: { type: String, default: null },
    providerPostUrl: { type: String, default: null },
    publishedAt: { type: Date, default: null },
    errorCode: { type: String, default: null },
    errorMessageSafe: { type: String, default: null },
  },
  { _id: true },
);

const HistorySchema = new Schema<IPostHistoryEntry>(
  {
    at: { type: Date, default: Date.now },
    action: { type: String, required: true },
    from: { type: String, default: null },
    to: { type: String, default: null },
    actorId: { type: Schema.Types.ObjectId, default: null },
    actorModel: { type: String, enum: ['User', 'TeamMember', 'System', null], default: null },
    note: { type: String, default: null },
  },
  { _id: false },
);

const MarketingPostSchema = new Schema<IMarketingPost>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    contentType: { type: String, enum: CONTENT_TYPES, default: 'image' },
    campaignId: { type: Schema.Types.ObjectId, ref: 'MarketingCampaign', default: null },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    ownerId: { type: Schema.Types.ObjectId, default: null },
    ownerModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    status: { type: String, enum: POST_STATUSES, default: 'draft' },
    scheduledAt: { type: Date, default: null },
    timezone: { type: String, default: 'UTC' },
    targets: { type: [TargetSchema], default: [] },
    approval: {
      required: { type: Boolean, default: true },
      requestedAt: { type: Date, default: null },
      requestedBy: { type: Schema.Types.ObjectId, default: null },
      approvedBy: { type: Schema.Types.ObjectId, default: null },
      approvedAt: { type: Date, default: null },
      rejectedReason: { type: String, default: null },
    },
    utm: {
      enabled: { type: Boolean, default: false },
      source: String, medium: String, campaign: String, content: String, term: String,
    },
    aiAssisted: { type: Boolean, default: false },
    history: { type: [HistorySchema], default: [] },
    version: { type: Number, default: 1 },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

MarketingPostSchema.index({ workspaceId: 1, isDeleted: 1, createdAt: -1 });
MarketingPostSchema.index({ workspaceId: 1, status: 1, scheduledAt: 1 });
MarketingPostSchema.index({ workspaceId: 1, campaignId: 1, status: 1 });
MarketingPostSchema.index({ workspaceId: 1, 'targets.connectionId': 1, scheduledAt: 1 });
MarketingPostSchema.index({ workspaceId: 1, 'targets.providerPostId': 1 }, { sparse: true });

export default mongoose.model<IMarketingPost>('MarketingPost', MarketingPostSchema);
