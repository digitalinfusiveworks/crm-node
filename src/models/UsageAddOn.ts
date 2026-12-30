import mongoose, { Document, Schema } from 'mongoose';

/**
 * A usage add-on ("top-up") a workspace bought on top of its plan: one payment, one
 * pack (AI credits, emails, storage, WhatsApp). Created only by the payment finaliser
 * (paymentEffects.creditTopup) once the money is captured, so a row always means
 * "paid". `paymentIntentId` is unique: the same payment can never grant a pack twice.
 */
export interface IUsageAddOn extends Document {
  workspaceId: mongoose.Types.ObjectId;
  packCode: string;                 // the usage tier the pack mirrors: starter | growth | business
  packName: string;
  usage: {
    aiCredits: number;
    emailCredits: number;
    storageBytes: number;
    whatsappCredits: number;
  };
  currency: string;
  amountMinor: number;              // before GST
  taxMinor: number;
  totalMinor: number;
  paymentIntentId: mongoose.Types.ObjectId;
  startsAt: Date;
  expiresAt: Date;
  /** Email credits of this pack lapse at expiresAt (a term-based email add-on). */
  emailsExpire: boolean;
  /** Set once the unused emails were taken off the balance, so a pack can never expire twice. */
  emailsExpiredAt?: Date | null;
  status: 'active' | 'cancelled';   // cancelled = refunded / revoked by the SuperAdmin
  createdAt: Date;
  updatedAt: Date;
}

const UsageAddOnSchema = new Schema<IUsageAddOn>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    packCode:    { type: String, required: true },
    packName:    { type: String, required: true },
    usage: {
      aiCredits:       { type: Number, default: 0, min: 0 },
      emailCredits:    { type: Number, default: 0, min: 0 },
      storageBytes:    { type: Number, default: 0, min: 0 },
      whatsappCredits: { type: Number, default: 0, min: 0 },
    },
    currency:    { type: String, required: true },
    amountMinor: { type: Number, required: true },
    taxMinor:    { type: Number, required: true },
    totalMinor:  { type: Number, required: true },
    paymentIntentId: { type: Schema.Types.ObjectId, ref: 'PaymentIntent', required: true },
    startsAt:    { type: Date, required: true },
    expiresAt:   { type: Date, required: true },
    emailsExpire:    { type: Boolean, default: false },
    emailsExpiredAt: { type: Date, default: null },
    status:      { type: String, enum: ['active', 'cancelled'], default: 'active' },
  },
  { timestamps: true },
);

UsageAddOnSchema.index({ paymentIntentId: 1 }, { unique: true });
UsageAddOnSchema.index({ workspaceId: 1, status: 1, expiresAt: 1 });
UsageAddOnSchema.index({ workspaceId: 1, emailsExpire: 1, emailsExpiredAt: 1, expiresAt: 1 });

export default mongoose.model<IUsageAddOn>('UsageAddOn', UsageAddOnSchema);
