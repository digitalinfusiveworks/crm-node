import mongoose, { Document, Schema } from 'mongoose';

/**
 * Lightweight in-process async job tracker (spec §23 "Queued → Processing →
 * Completed / Failed"). This workspace's deployment has no Redis/queue
 * infrastructure today, so rather than adding a new dependency/process,
 * long-running payroll operations (bulk payslip generation, bank/accounting
 * export, large report generation) are kicked off with `setImmediate` in
 * the same Node process and tracked here — the frontend polls
 * GET /api/jobs/:id the same way it would poll a "real" queue, so this can
 * be swapped for BullMQ/Redis later without changing the frontend contract.
 */

export const JOB_TYPES = [
  'BULK_PAYSLIP_GENERATE', 'BANK_EXPORT', 'ACCOUNTING_EXPORT', 'REPORT_GENERATE', 'BULK_SALARY_IMPORT',
] as const;
export type JobType = typeof JOB_TYPES[number];

export const JOB_STATUSES = ['QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED'] as const;
export type JobStatus = typeof JOB_STATUSES[number];

export interface IJobRun extends Document {
  workspaceId: mongoose.Types.ObjectId;
  type: JobType;
  status: JobStatus;
  progress: number; // 0-100, best-effort
  input?: unknown;
  result?: unknown; // e.g. { fileName, rowCount } for an export, or the report rows for a small report
  error?: string | null;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const JobRunSchema = new Schema<IJobRun>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: JOB_TYPES, required: true },
    status: { type: String, enum: JOB_STATUSES, default: 'QUEUED' },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    input: { type: Schema.Types.Mixed },
    result: { type: Schema.Types.Mixed },
    error: { type: String, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

JobRunSchema.index({ workspaceId: 1, type: 1, createdAt: -1 });

export default mongoose.model<IJobRun>('JobRun', JobRunSchema);
