import mongoose, { Document, Schema } from 'mongoose';
import { PAGE_TYPES, PageType } from '../services/seo/constants';

/**
 * One public page of the website that can be audited. Static pages are registered from the admin's
 * Public Pages catalogue; blog posts and glossary terms are synced from their own collections, so this
 * collection is the single place the SEO module looks pages up (it never duplicates BlogPost/GlossaryTerm).
 */
export type SeoPageSource = 'static' | 'blog' | 'glossary';
export type PageAuditStatus = 'never' | 'queued' | 'running' | 'completed' | 'failed';

export interface ISeoPage extends Document {
  path: string;
  title: string;
  category: string;
  source: SeoPageSource;
  refId?: mongoose.Types.ObjectId;
  pageType: PageType;
  pageTypeConfirmed: boolean;
  targetKeyword?: string;
  secondaryKeywords: string[];
  seoAuditEnabled: boolean;
  isActive: boolean;
  notes?: string;
  latestAuditRunId?: mongoose.Types.ObjectId;
  latestSeoScore: number | null;
  lastAuditedAt?: Date;
  auditStatus: PageAuditStatus;
  latestSummary?: {
    evaluated: number; passed: number; failed: number; warnings: number;
    manualReviews: number; notApplicable: number; notChecked: number;
  };
  /** Just enough of the last parsed page to compare pages with each other (duplicate titles etc.). */
  latestSnapshot?: {
    statusCode?: number; title?: string; titleHash?: string; metaDescription?: string; descHash?: string;
    h1?: string; canonical?: string; robots?: string; wordCount?: number; bodyHash?: string;
  };
  openIssueCount: number;
  verifiedIssueCount: number;
  totalIssueCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const SeoPageSchema = new Schema<ISeoPage>(
  {
    path: { type: String, required: true, trim: true, unique: true },
    title: { type: String, required: true, trim: true },
    category: { type: String, trim: true, default: 'Other', index: true },
    source: { type: String, enum: ['static', 'blog', 'glossary'], default: 'static', index: true },
    refId: { type: Schema.Types.ObjectId },
    pageType: { type: String, enum: PAGE_TYPES, default: 'custom', index: true },
    pageTypeConfirmed: { type: Boolean, default: false },
    targetKeyword: { type: String, trim: true, maxlength: 120 },
    secondaryKeywords: { type: [{ type: String, trim: true, maxlength: 120 }], default: [] },
    seoAuditEnabled: { type: Boolean, default: true },
    isActive: { type: Boolean, default: true, index: true },
    notes: { type: String, trim: true, maxlength: 2000 },
    latestAuditRunId: { type: Schema.Types.ObjectId, ref: 'SeoAuditRun' },
    latestSeoScore: { type: Number, default: null },
    lastAuditedAt: { type: Date },
    auditStatus: { type: String, enum: ['never', 'queued', 'running', 'completed', 'failed'], default: 'never', index: true },
    latestSummary: { type: Schema.Types.Mixed },
    latestSnapshot: { type: Schema.Types.Mixed },
    openIssueCount: { type: Number, default: 0 },
    verifiedIssueCount: { type: Number, default: 0 },
    totalIssueCount: { type: Number, default: 0 },
  },
  { timestamps: true, minimize: false }
);
SeoPageSchema.index({ source: 1, refId: 1 });
SeoPageSchema.index({ isActive: 1, latestSeoScore: 1 });

export default mongoose.model<ISeoPage>('SeoPage', SeoPageSchema);
