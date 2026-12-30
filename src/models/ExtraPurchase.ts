import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * An EXTRA purchase: seats and modules bought on top of a running plan, paid once for its own term (1, 12, 24 or 36
 * months) with its own payment, invoice and end date. It does not touch the main subscription: a workspace's
 * seats, modules and usage are the main plan plus every extra purchase that is still running (see services/extraPool.ts).
 *
 * Created by the payment finaliser (paymentEffects.extraPurchase), unique per payment intent so the same payment can
 * never grant twice. Nothing here renews on its own: it ends on `endsAt` and the customer buys again.
 */
export const EXTRA_STATUSES = ['active', 'expired'] as const;
export type ExtraStatus = typeof EXTRA_STATUSES[number];

export interface IExtraPurchase extends Document {
  workspaceId: Types.ObjectId;
  paymentIntentId: Types.ObjectId;
  seats: number;
  modules: string[];
  termMonths: number;
  startsAt: Date;
  endsAt: Date;
  status: ExtraStatus;
  currency: string;
  /** Per month, before tax, after offer discounts — what this purchase is worth each month. */
  monthlyMinor: number;
  amountMinor: number;   // taxable (what was paid before tax)
  taxMinor: number;
  totalMinor: number;
  seatPriceMinor?: number;
  modulePricesMinor?: { key: string; monthlyMinor: number }[];
  remindersSent: number[];
  createdAt: Date;
  updatedAt: Date;
}

const ExtraPurchaseSchema = new Schema<IExtraPurchase>(
  {
    workspaceId:     { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    paymentIntentId: { type: Schema.Types.ObjectId, ref: 'PaymentIntent', required: true, unique: true },
    seats:           { type: Number, required: true, min: 0 },
    modules:         { type: [String], default: [] },
    termMonths:      { type: Number, required: true, min: 1 },
    startsAt:        { type: Date, required: true },
    endsAt:          { type: Date, required: true },
    status:          { type: String, enum: EXTRA_STATUSES, default: 'active' },
    currency:        { type: String, required: true },
    monthlyMinor:    { type: Number, default: 0 },
    amountMinor:     { type: Number, required: true },
    taxMinor:        { type: Number, default: 0 },
    totalMinor:      { type: Number, required: true },
    seatPriceMinor:  Number,
    modulePricesMinor: { type: [{ _id: false, key: String, monthlyMinor: Number }], default: [] },
    remindersSent:   { type: [Number], default: [] },
  },
  { timestamps: true }
);

ExtraPurchaseSchema.index({ workspaceId: 1, status: 1, endsAt: 1 });

export default mongoose.model<IExtraPurchase>('ExtraPurchase', ExtraPurchaseSchema);
