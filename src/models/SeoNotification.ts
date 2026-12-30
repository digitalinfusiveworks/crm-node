import mongoose, { Document, Schema } from 'mongoose';

/**
 * In-app notifications for the people who work SEO issues. The platform's main Notification centre is
 * for workspace users; admin staff sign in to a separate console, so this module keeps its own feed.
 */
export type SeoNotificationType =
  | 'issue_assigned' | 'issue_reassigned' | 'issue_due_soon' | 'issue_overdue' | 'fix_submitted'
  | 'fix_rejected' | 'fix_verified' | 'scheduled_audit_done' | 'bulk_audit_done' | 'bulk_audit_failed';

export interface ISeoNotification extends Document {
  recipientId: mongoose.Types.ObjectId;
  type: SeoNotificationType;
  title: string;
  body?: string;
  issueId?: mongoose.Types.ObjectId;
  publicPageId?: mongoose.Types.ObjectId;
  jobId?: mongoose.Types.ObjectId;
  readAt?: Date;
  createdAt: Date;
}

const SeoNotificationSchema = new Schema<ISeoNotification>(
  {
    recipientId: { type: Schema.Types.ObjectId, required: true, index: true },
    type: { type: String, required: true },
    title: { type: String, required: true, maxlength: 200 },
    body: { type: String, maxlength: 500 },
    issueId: { type: Schema.Types.ObjectId },
    publicPageId: { type: Schema.Types.ObjectId },
    jobId: { type: Schema.Types.ObjectId },
    readAt: { type: Date },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
SeoNotificationSchema.index({ recipientId: 1, readAt: 1, createdAt: -1 });

export default mongoose.model<ISeoNotification>('SeoNotification', SeoNotificationSchema);
