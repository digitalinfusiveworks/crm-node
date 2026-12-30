import mongoose, { Document, Schema } from 'mongoose';

export interface ISeoVerificationLog extends Document {
  issueId: mongoose.Types.ObjectId;
  publicPageId: mongoose.Types.ObjectId;
  auditRunId?: mongoose.Types.ObjectId;
  previousStatus: string;
  newStatus: string;
  verificationResult: 'passed' | 'failed' | 'inconclusive' | 'manual_approved' | 'manual_rejected' | 'reopened';
  method: 'automated' | 'manual';
  verifiedBy?: mongoose.Types.ObjectId; // empty when the system did it
  verifiedByName: string;
  actualValue?: string;
  notes?: string;
  createdAt: Date;
}

const SeoVerificationLogSchema = new Schema<ISeoVerificationLog>(
  {
    issueId: { type: Schema.Types.ObjectId, ref: 'SeoIssue', required: true, index: true },
    publicPageId: { type: Schema.Types.ObjectId, ref: 'SeoPage', required: true, index: true },
    auditRunId: { type: Schema.Types.ObjectId, ref: 'SeoAuditRun' },
    previousStatus: { type: String, required: true },
    newStatus: { type: String, required: true },
    verificationResult: { type: String, enum: ['passed', 'failed', 'inconclusive', 'manual_approved', 'manual_rejected', 'reopened'], required: true },
    method: { type: String, enum: ['automated', 'manual'], default: 'automated' },
    verifiedBy: { type: Schema.Types.ObjectId },
    verifiedByName: { type: String, default: 'System' },
    actualValue: { type: String, maxlength: 2000 },
    notes: { type: String, maxlength: 2000 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export default mongoose.model<ISeoVerificationLog>('SeoVerificationLog', SeoVerificationLogSchema);
