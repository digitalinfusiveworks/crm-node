import mongoose, { Document, Schema } from 'mongoose';

/**
 * Email unsubscribes / bounces / complaints. (WhatsApp opt-outs live in Marketing's MarketingConsent, which is the one
 * consent store for that channel — we read it, never duplicate it.)
 * These never expire by themselves. The one exception is 'validation' (SES judged the address likely undeliverable),
 * which blocks for VALIDATION_BLOCK_DAYS and then goes. Every read must use
 * liveSuppression() (services/suppressionRules.ts): the TTL monitor lags.
 */
export interface IAutomationSuppression extends Document {
  workspaceId: mongoose.Types.ObjectId;
  channel: 'email';
  address: string;
  reason: 'unsubscribe' | 'bounce' | 'complaint' | 'manual' | 'validation';
  source: string;
  expiresAt?: Date | null;           // set for 'validation' only
  leadId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
}
const S = new Schema<IAutomationSuppression>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    channel: { type: String, enum: ['email'], default: 'email' },
    address: { type: String, required: true, lowercase: true, trim: true },
    reason: { type: String, enum: ['unsubscribe', 'bounce', 'complaint', 'manual', 'validation'], required: true },
    expiresAt: { type: Date, default: null },
    source: { type: String, default: 'unknown' },
    leadId: { type: Schema.Types.ObjectId, default: null },
    createdBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
S.index({ workspaceId: 1, channel: 1, address: 1 }, { unique: true });
S.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // only rows with a date are ever removed
export default mongoose.model<IAutomationSuppression>('AutomationSuppression', S);
