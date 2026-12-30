import mongoose, { Document, Schema } from 'mongoose';

/** The one settings document for the SEO module (key 'default'). API keys are NEVER stored here — they come from the environment. */
export interface ISeoSettings extends Document {
  key: string;
  baseUrl?: string;
  allowedHosts: string[];
  userAgent: string;
  respectRobotsTxt: boolean;
  requestTimeoutMs: number;
  maxHtmlBytes: number;
  concurrency: number;
  requestDelayMs: number;
  checkInternalLinks: boolean;
  checkExternalLinks: boolean;
  maxInternalLinksChecked: number;
  maxExternalLinksChecked: number;
  maxImagesChecked: number;
  pagespeedEnabled: boolean;
  pagespeedStrategies: Array<'mobile' | 'desktop'>;
  renderedModeEnabled: boolean;
  issuesFromWarnings: boolean;
  recurrenceMode: 'reopen' | 'new_linked';
  dueSoonHours: number;
  issueSeq: number;
  integrations: {
    pagespeed?: { lastSuccessAt?: Date; lastErrorAt?: Date; lastError?: string };
    rendering?: { lastSuccessAt?: Date; lastErrorAt?: Date; lastError?: string };
  };
  updatedBy?: mongoose.Types.ObjectId;
  updatedAt: Date;
}

const SeoSettingsSchema = new Schema<ISeoSettings>(
  {
    key: { type: String, default: 'default', unique: true },
    baseUrl: { type: String, trim: true },
    allowedHosts: { type: [String], default: [] },
    userAgent: { type: String, default: 'KeywordsFlySEOAudit/1.0 (+site audit; read-only)' },
    respectRobotsTxt: { type: Boolean, default: true },
    requestTimeoutMs: { type: Number, default: 15000 },
    maxHtmlBytes: { type: Number, default: 3 * 1024 * 1024 },
    concurrency: { type: Number, default: 2 },
    requestDelayMs: { type: Number, default: 250 },
    checkInternalLinks: { type: Boolean, default: true },
    checkExternalLinks: { type: Boolean, default: true },
    maxInternalLinksChecked: { type: Number, default: 40 },
    maxExternalLinksChecked: { type: Number, default: 15 },
    maxImagesChecked: { type: Number, default: 20 },
    pagespeedEnabled: { type: Boolean, default: true },
    pagespeedStrategies: { type: [String], default: ['mobile', 'desktop'] },
    renderedModeEnabled: { type: Boolean, default: false },
    issuesFromWarnings: { type: Boolean, default: false },
    recurrenceMode: { type: String, enum: ['reopen', 'new_linked'], default: 'reopen' },
    dueSoonHours: { type: Number, default: 48 },
    issueSeq: { type: Number, default: 0 },
    integrations: { type: Schema.Types.Mixed, default: {} },
    updatedBy: { type: Schema.Types.ObjectId },
  },
  { timestamps: { createdAt: false, updatedAt: true }, minimize: false }
);

export default mongoose.model<ISeoSettings>('SeoSettings', SeoSettingsSchema);
