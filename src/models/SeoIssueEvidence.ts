import mongoose, { Document, Schema } from 'mongoose';

/** Evidence a developer (or reviewer) attaches to an issue: a link (pull request, screenshot, live URL) or a written note. */
export interface ISeoIssueEvidence extends Document {
  issueId: mongoose.Types.ObjectId;
  uploadedBy?: mongoose.Types.ObjectId;
  uploadedByName: string;
  evidenceType: 'url' | 'screenshot' | 'pull_request' | 'note';
  url?: string;
  description: string;
  createdAt: Date;
}

const SeoIssueEvidenceSchema = new Schema<ISeoIssueEvidence>(
  {
    issueId: { type: Schema.Types.ObjectId, ref: 'SeoIssue', required: true, index: true },
    uploadedBy: { type: Schema.Types.ObjectId },
    uploadedByName: { type: String, required: true },
    evidenceType: { type: String, enum: ['url', 'screenshot', 'pull_request', 'note'], default: 'url' },
    url: { type: String, maxlength: 2000 },
    description: { type: String, default: '', maxlength: 2000 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export default mongoose.model<ISeoIssueEvidence>('SeoIssueEvidence', SeoIssueEvidenceSchema);
