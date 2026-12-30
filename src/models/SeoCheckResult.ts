import mongoose, { Document, Schema } from 'mongoose';
import { CATEGORIES, CHECK_METHODS, CHECK_STATUSES, SEVERITIES } from '../services/seo/constants';

/** The outcome of one rule on one page in one audit run. Written once; the only later change is the linked issue id. */
export interface ISeoCheckResult extends Document {
  auditRunId: mongoose.Types.ObjectId;
  publicPageId: mongoose.Types.ObjectId;
  ruleId?: mongoose.Types.ObjectId;
  ruleKey: string;
  ruleVersion: number;
  templateVersion: number;
  category: string;
  name: string;
  checkMethod: string;
  status: (typeof CHECK_STATUSES)[number];
  severity: (typeof SEVERITIES)[number];
  weight: number;
  aliasOf?: string | null;
  actualValue?: string;
  expectedValue?: string;
  finding?: string;
  recommendation?: string;
  evidence?: Record<string, any>;
  evaluationMethod: string;
  limitations?: string;
  issueId?: mongoose.Types.ObjectId;
  checkedAt: Date;
}

const SeoCheckResultSchema = new Schema<ISeoCheckResult>(
  {
    auditRunId: { type: Schema.Types.ObjectId, ref: 'SeoAuditRun', required: true },
    publicPageId: { type: Schema.Types.ObjectId, ref: 'SeoPage', required: true },
    ruleId: { type: Schema.Types.ObjectId, ref: 'SeoChecklistRule' },
    ruleKey: { type: String, required: true },
    ruleVersion: { type: Number, default: 1 },
    templateVersion: { type: Number, default: 1 },
    category: { type: String, enum: CATEGORIES, required: true },
    name: { type: String, required: true },
    checkMethod: { type: String, enum: CHECK_METHODS, default: 'automated' },
    status: { type: String, enum: CHECK_STATUSES, required: true },
    severity: { type: String, enum: SEVERITIES, default: 'medium' },
    weight: { type: Number, default: 2 },
    aliasOf: { type: String, default: null },
    actualValue: { type: String, maxlength: 2000 },
    expectedValue: { type: String, maxlength: 1000 },
    finding: { type: String, maxlength: 2000 },
    recommendation: { type: String, maxlength: 2000 },
    evidence: { type: Schema.Types.Mixed },
    evaluationMethod: { type: String, default: 'html' },
    limitations: { type: String, maxlength: 1000 },
    issueId: { type: Schema.Types.ObjectId, ref: 'SeoIssue' },
    checkedAt: { type: Date, default: Date.now },
  },
  { minimize: false }
);
// Every read of this collection filters by auditRunId (open a run, compare two runs, export checks), so this one index
// serves them all. Two more used to live here — { status } and { publicPageId, ruleKey, checkedAt } — but production
// index stats showed zero uses and they cost ~9 MB, so they were removed.
SeoCheckResultSchema.index({ auditRunId: 1, category: 1 });

export default mongoose.model<ISeoCheckResult>('SeoCheckResult', SeoCheckResultSchema);
