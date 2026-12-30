import mongoose, { Document, Schema } from 'mongoose';

/**
 * Addresses that do not exist (hard bounces), for every workspace: nobody can reach them, and sending to them again
 * hurts our reputation with SES and Brevo. Unsubscribes and spam complaints are about ONE sender, so those live in
 * AutomationSuppression instead. No TTL: a SuperAdmin removes an address if it starts working again.
 */
export interface IEmailSuppression extends Document {
  address: string;
  reason: 'bounce';
  provider: string;
  detail: string;
  createdAt: Date;
}
const S = new Schema<IEmailSuppression>(
  {
    address: { type: String, required: true, lowercase: true, trim: true, unique: true },
    reason: { type: String, enum: ['bounce'], default: 'bounce' },
    provider: { type: String, default: '' },
    detail: { type: String, default: '', maxlength: 300 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
export default mongoose.model<IEmailSuppression>('EmailSuppression', S);
