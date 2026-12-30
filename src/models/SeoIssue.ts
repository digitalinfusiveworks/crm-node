import mongoose, { Document, Schema } from 'mongoose';
import { CATEGORIES, ISSUE_STATUSES, OPEN_ISSUE_STATUSES, PRIORITIES, SEVERITIES } from '../services/seo/constants';

export interface ISeoIssue extends Document {
  number: number;
  key: string; // SEO-001
  publicPageId: mongoose.Types.ObjectId;
  ruleId?: mongoose.Types.ObjectId;
  ruleKey: string;
  category: string;
  checkMethod: string;
  title: string;
  finding?: string;
  actualValue?: string;
  expectedValue?: string;
  recommendedFix?: string;
  /** Written by the SEO manager: extra implementation guidance for the developer. */
  guidance?: string;
  severity: (typeof SEVERITIES)[number];
  priority: (typeof PRIORITIES)[number];
  status: (typeof ISSUE_STATUSES)[number];
  /** true while the issue is open in any sense (see OPEN_ISSUE_STATUSES). Set automatically from status on every save. */
  isOpen: boolean;
  assignedTo?: mongoose.Types.ObjectId;
  assignedToName?: string;
  assignedBy?: mongoose.Types.ObjectId;
  assignedAt?: Date;
  dueDate?: Date;
  developerNotes?: string;
  firstDetectedAuditRunId?: mongoose.Types.ObjectId;
  latestDetectedAuditRunId?: mongoose.Types.ObjectId;
  /** Status of this rule in the newest audit — lets the UI say "now passing, ready to submit". */
  latestResultStatus?: string;
  detections: Array<{ runId: mongoose.Types.ObjectId; at: Date; status: string; actual?: string; finding?: string }>;
  submittedAt?: Date;
  verifiedAt?: Date;
  verifiedBy?: mongoose.Types.ObjectId;
  verificationAuditRunId?: mongoose.Types.ObjectId;
  resolutionSummary?: string;
  rejectionReason?: string;
  recurrenceCount: number;
  createdVia: 'audit' | 'manual';
  createdBy?: mongoose.Types.ObjectId;
  dueSoonNotifiedAt?: Date;
  overdueNotifiedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const SeoIssueSchema = new Schema<ISeoIssue>(
  {
    number: { type: Number, required: true, unique: true },
    key: { type: String, required: true, unique: true },
    publicPageId: { type: Schema.Types.ObjectId, ref: 'SeoPage', required: true, index: true },
    ruleId: { type: Schema.Types.ObjectId, ref: 'SeoChecklistRule' },
    ruleKey: { type: String, required: true, index: true },
    category: { type: String, enum: CATEGORIES, required: true, index: true },
    checkMethod: { type: String, default: 'automated' },
    title: { type: String, required: true, maxlength: 300 },
    finding: { type: String, maxlength: 2000 },
    actualValue: { type: String, maxlength: 2000 },
    expectedValue: { type: String, maxlength: 1000 },
    recommendedFix: { type: String, maxlength: 2000 },
    guidance: { type: String, maxlength: 4000 },
    severity: { type: String, enum: SEVERITIES, default: 'medium', index: true },
    priority: { type: String, enum: PRIORITIES, default: 'P3', index: true },
    status: { type: String, enum: ISSUE_STATUSES, default: 'open', index: true },
    isOpen: { type: Boolean, default: true },
    assignedTo: { type: Schema.Types.ObjectId, index: true },
    assignedToName: { type: String },
    assignedBy: { type: Schema.Types.ObjectId },
    assignedAt: { type: Date },
    dueDate: { type: Date, index: true },
    developerNotes: { type: String, maxlength: 4000 },
    firstDetectedAuditRunId: { type: Schema.Types.ObjectId, ref: 'SeoAuditRun' },
    latestDetectedAuditRunId: { type: Schema.Types.ObjectId, ref: 'SeoAuditRun' },
    latestResultStatus: { type: String },
    detections: { type: [Schema.Types.Mixed] as any, default: [] },
    submittedAt: { type: Date },
    verifiedAt: { type: Date },
    verifiedBy: { type: Schema.Types.ObjectId },
    verificationAuditRunId: { type: Schema.Types.ObjectId, ref: 'SeoAuditRun' },
    resolutionSummary: { type: String, maxlength: 2000 },
    rejectionReason: { type: String, maxlength: 2000 },
    recurrenceCount: { type: Number, default: 0 },
    createdVia: { type: String, enum: ['audit', 'manual'], default: 'audit' },
    createdBy: { type: Schema.Types.ObjectId },
    dueSoonNotifiedAt: { type: Date },
    overdueNotifiedAt: { type: Date },
  },
  { timestamps: true, minimize: false }
);
// Keep isOpen in step with status. Every status change in this module goes through save(); the few updateOne/findByIdAndUpdate
// calls only touch dates, priority and guidance, never status.
SeoIssueSchema.pre('save', function () {
  this.isOpen = (OPEN_ISSUE_STATUSES as string[]).includes(this.status);
});
// "Prevent duplicate open issues for the same page and rule" — enforced by the database, not just by the code that checks first.
// Plain equality on a boolean, not "status is one of …": older MongoDB versions reject $in in a partial index.
SeoIssueSchema.index(
  { publicPageId: 1, ruleKey: 1 },
  { unique: true, partialFilterExpression: { isOpen: true }, name: 'one_open_issue_per_page_rule_v2' }
);
SeoIssueSchema.index({ status: 1, assignedTo: 1 });
SeoIssueSchema.index({ status: 1, dueDate: 1 });

export default mongoose.model<ISeoIssue>('SeoIssue', SeoIssueSchema);
