import mongoose, { Document, Schema } from 'mongoose';
import { AUDIT_MODES, RUN_STATUSES, TRIGGERS } from '../services/seo/constants';

export interface ISeoAuditRun extends Document {
  publicPageId: mongoose.Types.ObjectId;
  url: string;
  finalUrl?: string;
  pageType: string;
  triggerType: (typeof TRIGGERS)[number];
  /** What was asked for, and what actually ran (rendered falls back to html when no browser is available). */
  auditMode: (typeof AUDIT_MODES)[number];
  modeUsed?: (typeof AUDIT_MODES)[number];
  templateId?: mongoose.Types.ObjectId;
  templateVersion?: number;
  scoringPolicyVersion?: number;
  status: (typeof RUN_STATUSES)[number];
  /** true while queued or running, false once finished/failed/cancelled. Drives the "one active audit per page" index. */
  isActive: boolean;
  queuedAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  durationMs?: number;
  score: number | null;
  summary?: {
    evaluated: number; passed: number; failed: number; warnings: number; manualReviews: number;
    notApplicable: number; notChecked: number; passedWeight: number; evaluatedWeight: number; total: number;
  };
  http?: { status?: number; redirects: Array<{ from: string; to: string; status: number }>; timeMs?: number; bytes?: number; contentType?: string };
  performanceData?: Record<string, any>;
  /** Things this audit could not establish (JavaScript-only content, no PageSpeed data, ...). Shown on the report. */
  limitations: string[];
  errorDetails?: { type: string; message: string };
  /** Set when this run's per-check rows were removed because newer audits of the page replaced them (see services/seo/retention.ts). The run itself, its score and summary stay. */
  detailsPurgedAt?: Date;
  /** Where this audit's full report was saved in S3 (see services/seo/reportStore.ts). Removed when the audit leaves the newest few. */
  report?: { key: string; bytes: number; storedAt: Date };
  snapshot?: Record<string, any>;
  jobId?: mongoose.Types.ObjectId;
  verifyIssueIds: mongoose.Types.ObjectId[];
  createdBy?: mongoose.Types.ObjectId;
  createdByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const SeoAuditRunSchema = new Schema<ISeoAuditRun>(
  {
    publicPageId: { type: Schema.Types.ObjectId, ref: 'SeoPage', required: true, index: true },
    url: { type: String, required: true },
    finalUrl: { type: String },
    pageType: { type: String, default: 'custom' },
    triggerType: { type: String, enum: TRIGGERS, default: 'manual' },
    auditMode: { type: String, enum: AUDIT_MODES, default: 'html' },
    modeUsed: { type: String, enum: AUDIT_MODES },
    templateId: { type: Schema.Types.ObjectId, ref: 'SeoChecklistTemplate' },
    templateVersion: { type: Number },
    scoringPolicyVersion: { type: Number },
    status: { type: String, enum: RUN_STATUSES, default: 'queued', index: true },
    isActive: { type: Boolean, default: true },
    queuedAt: { type: Date, default: Date.now },
    startedAt: { type: Date },
    completedAt: { type: Date },
    durationMs: { type: Number },
    score: { type: Number, default: null },
    summary: { type: Schema.Types.Mixed },
    http: { type: Schema.Types.Mixed },
    performanceData: { type: Schema.Types.Mixed },
    limitations: { type: [String], default: [] },
    errorDetails: { type: Schema.Types.Mixed },
    detailsPurgedAt: { type: Date },
    report: { type: new Schema({ key: String, bytes: Number, storedAt: Date }, { _id: false }) },
    snapshot: { type: Schema.Types.Mixed },
    jobId: { type: Schema.Types.ObjectId, ref: 'SeoAuditJob' },
    verifyIssueIds: { type: [{ type: Schema.Types.ObjectId }], default: [] },
    createdBy: { type: Schema.Types.ObjectId },
    createdByName: { type: String },
  },
  { timestamps: true, minimize: false }
);
SeoAuditRunSchema.index({ publicPageId: 1, createdAt: -1 });
// "Avoid overlapping runs for the same page": at most one active run per page, enforced by the database.
// The condition is a plain equality on a boolean (isActive) rather than "status is one of …", because older MongoDB
// versions only accept simple conditions in a partial index and refuse an $in list.
SeoAuditRunSchema.index(
  { publicPageId: 1 },
  { unique: true, partialFilterExpression: { isActive: true }, name: 'one_active_run_per_page_v2' }
);

export default mongoose.model<ISeoAuditRun>('SeoAuditRun', SeoAuditRunSchema);
