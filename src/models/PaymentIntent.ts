import mongoose, { Document, Schema, Types } from 'mongoose';
import { GATEWAY_CODES, GatewayCode } from '../config/payments';

/**
 * A payment we are expecting, with the EXACT amount and currency we expect
 * (BILLING_V2_PLAN.md §7): a prepaid purchase, a monthly charge our engine
 * raises against a mandate, a proration charge, a pay-now renewal or a credit
 * top-up. A captured amount that doesn't match → `needs_review`, no access.
 * (Only legacy / PayPal gateway-run subscriptions charge without one.)
 *
 * Our intent id is sent to the gateway as the order reference / receipt, so
 * any webhook can be matched back to it.
 *
 * OWNER-PAYMENTS HOOK (not built): `ownerType: 'workspace'` +
 * `purpose: 'client_invoice'` are reserved for a workspace collecting money
 * from its own clients through its own gateway account. Nothing creates them
 * yet — see services/payments/credentials.ts.
 */
export const INTENT_PURPOSES = ['prepaid_purchase', 'recurring_charge', 'plan_change', 'renewal_paynow', 'credit_topup', 'extra_purchase', 'renewal_bundle', 'client_invoice'] as const;
export type IntentPurpose = typeof INTENT_PURPOSES[number];

export const INTENT_STATUSES = ['created', 'pending', 'succeeded', 'failed', 'expired', 'cancelled', 'needs_review'] as const;
export type IntentStatus = typeof INTENT_STATUSES[number];

export interface IPaymentIntent extends Document {
  workspaceId: Types.ObjectId;
  ownerType: 'platform' | 'workspace';
  purpose: IntentPurpose;
  subscriptionId?: Types.ObjectId;
  metadata: Record<string, any>;

  currency: string;
  amountMinor: number;   // taxable
  taxMinor: number;
  totalMinor: number;    // charged

  gateway: GatewayCode;
  gatewayOrderId?: string;
  gatewayPaymentId?: string;
  /** recurring_charge: the debit date this charge is for (idempotency is per subscription + date + attempt). */
  chargeFor?: Date;
  status: IntentStatus;
  reviewReason?: string;
  attempts: { at: Date; status: string; gatewayRef?: string; errorCode?: string; errorMessage?: string }[];
  idempotencyKey: string;
  expiresAt?: Date;
  succeededAt?: Date;
  appliedAt?: Date;      // set once its effect (plan switch, period extension, credits) has been applied

  createdAt: Date;
  updatedAt: Date;
}

const PaymentIntentSchema = new Schema<IPaymentIntent>(
  {
    workspaceId:    { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    ownerType:      { type: String, enum: ['platform', 'workspace'], default: 'platform' },
    purpose:        { type: String, enum: INTENT_PURPOSES, required: true },
    subscriptionId: { type: Schema.Types.ObjectId, ref: 'Subscription' },
    metadata:       { type: Schema.Types.Mixed, default: {} },

    currency:    { type: String, required: true },
    amountMinor: { type: Number, required: true, min: 0 },
    taxMinor:    { type: Number, default: 0 },
    totalMinor:  { type: Number, required: true, min: 1 },

    gateway:          { type: String, enum: GATEWAY_CODES, required: true },
    gatewayOrderId:   String,
    gatewayPaymentId: String,
    chargeFor:        Date,
    status:           { type: String, enum: INTENT_STATUSES, default: 'created' },
    reviewReason:     String,
    attempts: [{
      _id: false,
      at:           { type: Date, default: () => new Date() },
      status:       String,
      gatewayRef:   String,
      errorCode:    String,
      errorMessage: String,
    }],
    idempotencyKey: { type: String, required: true, unique: true },
    expiresAt:      Date,
    succeededAt:    Date,
    appliedAt:      Date,
  },
  { timestamps: true }
);

PaymentIntentSchema.index({ gateway: 1, gatewayOrderId: 1 }, { sparse: true });
PaymentIntentSchema.index({ status: 1, createdAt: 1 });

export default mongoose.model<IPaymentIntent>('PaymentIntent', PaymentIntentSchema);
