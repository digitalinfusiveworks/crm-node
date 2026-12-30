import mongoose, { Document, Schema } from 'mongoose';

/**
 * Payment — a record of money received against an Invoice (spec §13
 * "Payments Readiness"). Full payment-gateway processing is explicitly out
 * of scope for this phase; this model exists so manual payment recording
 * works today and a gateway integration can slot in later without a schema
 * change (a gateway webhook would just create a Payment the same way
 * controllers/invoices.ts recordPayment() does now).
 *
 * A Payment is never deleted once recorded (spec §25 audit trail — money
 * movements must stay in history). To reverse one, record a matching
 * negative-effect correction via status: 'Voided' rather than removing the
 * document; controllers/invoices.ts excludes voided payments from
 * amountPaid recalculation.
 */

export const PAYMENT_METHODS = [
  'Bank Transfer', 'Cash', 'Card', 'UPI', 'Payment Gateway', 'Other',
] as const;
export type PaymentMethod = typeof PAYMENT_METHODS[number];

export const PAYMENT_STATUSES = ['Recorded', 'Voided'] as const;
export type PaymentStatus = typeof PAYMENT_STATUSES[number];

export interface IPayment extends Document {
  workspaceId: mongoose.Types.ObjectId;

  invoiceId: mongoose.Types.ObjectId;
  clientId:  mongoose.Types.ObjectId;

  amount:   number;
  currency: string;

  paymentDate:    Date;
  paymentMethod:  PaymentMethod;
  referenceNumber?: string;

  status: PaymentStatus;
  notes?: string;

  voidedAt?:     Date;
  voidedReason?: string;

  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';

  createdAt: Date;
  updatedAt: Date;
}

const PaymentSchema = new Schema<IPayment>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', required: true },
    clientId:  { type: Schema.Types.ObjectId, ref: 'Client', required: true },

    amount:   { type: Number, required: true, min: 0.01 },
    currency: { type: String, required: true },

    paymentDate:   { type: Date, required: true, default: () => new Date() },
    paymentMethod: { type: String, enum: PAYMENT_METHODS, required: true },
    referenceNumber: { type: String, trim: true },

    status: { type: String, enum: PAYMENT_STATUSES, default: 'Recorded' },
    notes:  { type: String, trim: true },

    voidedAt:     { type: Date },
    voidedReason: { type: String, trim: true },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

PaymentSchema.index({ workspaceId: 1, invoiceId: 1 });
PaymentSchema.index({ workspaceId: 1, clientId: 1 });
PaymentSchema.index({ workspaceId: 1, paymentDate: -1 });

export default mongoose.model<IPayment>('Payment', PaymentSchema);
