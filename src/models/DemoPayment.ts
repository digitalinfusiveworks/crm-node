import mongoose, { Document, Schema } from 'mongoose';

/**
 * State of one fake ("demo") payment step — see config/payments.ts demoPaymentsEnabled().
 * Only ever written while demo payments are on; nothing here is a real payment.
 *
 *   order    one-time checkout (prepaid plan, add-on, pay-now …)
 *   mandate  monthly auto-pay authorisation
 *   charge   a monthly debit raised by our scheduler (settles as paid straight away)
 *
 * `outcome` is set when the person presses "Payment successful" / "Payment failed" in the
 * dummy payment window (POST /api/billing/demo/complete), and read back by the demo adapter.
 */
export interface IDemoPayment extends Document {
  reference: string;                 // the order / mandate reference handed to the browser
  kind: 'order' | 'mandate' | 'charge';
  gateway: string;                   // the gateway the person picked (razorpay | paypal | …)
  workspaceId: string;
  intentId?: string;
  amountMinor: number;
  currency: string;
  maxAmountMinor?: number;
  method?: string;
  customerId?: string;
  paymentId?: string;                // set once the outcome is 'success' (or 'failed' for a charge)
  outcome: 'pending' | 'success' | 'failed';
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const DemoPaymentSchema = new Schema<IDemoPayment>(
  {
    reference:   { type: String, required: true, unique: true },
    kind:        { type: String, enum: ['order', 'mandate', 'charge'], required: true },
    gateway:     { type: String, required: true },
    workspaceId: { type: String, required: true, index: true },
    intentId:    { type: String, index: true },
    amountMinor: { type: Number, default: 0 },
    currency:    { type: String, default: 'INR' },
    maxAmountMinor: Number,
    method:      String,
    customerId:  String,
    paymentId:   { type: String, index: true },
    outcome:     { type: String, enum: ['pending', 'success', 'failed'], default: 'pending' },
    completedAt: Date,
  },
  { timestamps: true },
);

// Demo rows are throw-away: drop them after 60 days.
DemoPaymentSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 86_400 });

export default mongoose.model<IDemoPayment>('DemoPayment', DemoPaymentSchema);
