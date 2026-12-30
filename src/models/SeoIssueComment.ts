import mongoose, { Document, Schema } from 'mongoose';

export interface ISeoIssueComment extends Document {
  issueId: mongoose.Types.ObjectId;
  authorId?: mongoose.Types.ObjectId;
  authorName: string;
  /** comment = typed by a person · review = reviewer feedback · system = status changes and audit results */
  kind: 'comment' | 'review' | 'system';
  comment: string;
  createdAt: Date;
}

const SeoIssueCommentSchema = new Schema<ISeoIssueComment>(
  {
    issueId: { type: Schema.Types.ObjectId, ref: 'SeoIssue', required: true, index: true },
    authorId: { type: Schema.Types.ObjectId },
    authorName: { type: String, required: true },
    kind: { type: String, enum: ['comment', 'review', 'system'], default: 'comment' },
    comment: { type: String, required: true, maxlength: 4000 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
SeoIssueCommentSchema.index({ issueId: 1, createdAt: 1 });

export default mongoose.model<ISeoIssueComment>('SeoIssueComment', SeoIssueCommentSchema);
