import mongoose, { Document, Schema } from 'mongoose';

/** One row per workspace (created lazily with defaults from config/marketing.ts). */
export interface IMarketingSettings extends Document {
  workspaceId: mongoose.Types.ObjectId;
  timezone: string;
  dateFormat: string;
  language: string;
  approval: { requireForAll: boolean };
  notifications: { onPublishFailure: boolean; onPublish: boolean };
  duplicateWarning: boolean;
  messaging: { respectOptOut: boolean; frequencyCapEnabled: boolean; maxPromotional: number; windowDays: number };
  ai: {
    enabled: boolean;
    /** Locked on: AI output is never auto-published or auto-sent (handover §13). */
    requireHumanReview: boolean;
    monthlyLimit: number;
    /** How long generated drafts are kept (days). */
    historyDays: number;
    brandVoice: { description: string; tone: string; dos: string[]; donts: string[] };
  };
  tracking: { utmSource?: string; utmMedium?: string };
  retention: { messageDays: number };
  /** Kill switches — apply instantly, no deploy. */
  automation: { globalPause: boolean };
  pausedProviders: string[];
  savedReplies: Array<{ _id?: mongoose.Types.ObjectId; title: string; body: string }>;
  version: number;
  updatedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
const MarketingSettingsSchema = new Schema<IMarketingSettings>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    timezone: { type: String, default: 'Asia/Kolkata' },
    dateFormat: { type: String, default: 'DD MMM YYYY' },
    language: { type: String, default: 'en' },
    approval: { requireForAll: { type: Boolean, default: true } },
    notifications: { onPublishFailure: { type: Boolean, default: true }, onPublish: { type: Boolean, default: false } },
    duplicateWarning: { type: Boolean, default: true },
    messaging: {
      respectOptOut: { type: Boolean, default: true },
      frequencyCapEnabled: { type: Boolean, default: true },
      maxPromotional: { type: Number, default: 2 },
      windowDays: { type: Number, default: 7 },
    },
    ai: {
      enabled: { type: Boolean, default: true },
      requireHumanReview: { type: Boolean, default: true },
      monthlyLimit: { type: Number, default: 200 },
      historyDays: { type: Number, default: 30 },
      brandVoice: {
        description: { type: String, default: '' },
        tone: { type: String, default: '' },
        dos: { type: [String], default: [] },
        donts: { type: [String], default: [] },
      },
    },
    tracking: { utmSource: String, utmMedium: String },
    retention: { messageDays: { type: Number, default: 365 } },
    automation: { globalPause: { type: Boolean, default: false } },
    pausedProviders: { type: [String], default: [] },
    savedReplies: { type: [{ title: { type: String, required: true, maxlength: 80 }, body: { type: String, required: true, maxlength: 1000 } }], default: [] },
    version: { type: Number, default: 1 },
    updatedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);
export default mongoose.model<IMarketingSettings>('MarketingSettings', MarketingSettingsSchema);
