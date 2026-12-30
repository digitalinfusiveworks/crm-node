import mongoose, { Document, Schema } from 'mongoose';
import { AUDIT_MODES, JOB_ITEM_STATUSES, JOB_STATUSES, TRIGGERS } from '../services/seo/constants';

/** A queued batch of page audits (a single re-audit is a batch of one). Worked off by services/seo/queue.ts. */
export interface ISeoJobItem {
  _id?: mongoose.Types.ObjectId;
  publicPageId: mongoose.Types.ObjectId;
  runId?: mongoose.Types.ObjectId;
  status: (typeof JOB_ITEM_STATUSES)[number];
  attempts: number;
  startedAt?: Date;
  finishedAt?: Date;
  error?: string;
}

export interface ISeoAuditJob extends Document {
  type: 'single' | 'bulk' | 'scheduled';
  trigger: (typeof TRIGGERS)[number];
  scopeLabel: string;
  status: (typeof JOB_STATUSES)[number];
  mode: (typeof AUDIT_MODES)[number];
  items: ISeoJobItem[];
  scheduleId?: mongoose.Types.ObjectId;
  requestedBy?: mongoose.Types.ObjectId;
  requestedByName?: string;
  verifyIssueIds: mongoose.Types.ObjectId[];
  startedAt?: Date;
  finishedAt?: Date;
  notifiedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ItemSchema = new Schema<ISeoJobItem>(
  {
    publicPageId: { type: Schema.Types.ObjectId, ref: 'SeoPage', required: true },
    runId: { type: Schema.Types.ObjectId, ref: 'SeoAuditRun' },
    status: { type: String, enum: JOB_ITEM_STATUSES, default: 'queued' },
    attempts: { type: Number, default: 0 },
    startedAt: { type: Date },
    finishedAt: { type: Date },
    error: { type: String, maxlength: 500 },
  },
  { _id: true }
);

const SeoAuditJobSchema = new Schema<ISeoAuditJob>(
  {
    type: { type: String, enum: ['single', 'bulk', 'scheduled'], default: 'single' },
    trigger: { type: String, enum: TRIGGERS, default: 'manual' },
    scopeLabel: { type: String, default: '' },
    status: { type: String, enum: JOB_STATUSES, default: 'queued', index: true },
    mode: { type: String, enum: AUDIT_MODES, default: 'html' },
    items: { type: [ItemSchema], default: [] },
    scheduleId: { type: Schema.Types.ObjectId, ref: 'SeoAuditSchedule' },
    requestedBy: { type: Schema.Types.ObjectId },
    requestedByName: { type: String },
    verifyIssueIds: { type: [{ type: Schema.Types.ObjectId }], default: [] },
    startedAt: { type: Date },
    finishedAt: { type: Date },
    notifiedAt: { type: Date },
  },
  { timestamps: true }
);
SeoAuditJobSchema.index({ status: 1, createdAt: 1 });

export default mongoose.model<ISeoAuditJob>('SeoAuditJob', SeoAuditJobSchema);
