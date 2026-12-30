import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * A workspace owner or Admin asking the SuperAdmin for a refund
 * (BILLING_V2_PLAN.md §6.4). Only the SuperAdmin approves and issues it;
 * approving runs the normal refund path (gateway refund → credit note →
 * invoice status → partner event).
 */
export const REFUND_REQUEST_STATUSES = ['open', 'approved', 'rejected', 'refunded', 'failed'] as const;
export type RefundRequestStatus = typeof REFUND_REQUEST_STATUSES[number];

export interface IRefundRequest extends Document {
  workspaceId: Types.ObjectId;
  paymentId: Types.ObjectId;          // BillingPayment
  amountMinor?: number | null;        // null = full remaining amount
  currency: string;
  reason: string;
  requestedBy: string;                // 'owner:<id>' | 'admin:<memberId>'
  requestedByName?: string;
  status: RefundRequestStatus;
  superadminNote?: string;
  decidedBy?: string;
  decidedAt?: Date;
  refundId?: string;
  refundedMinor?: number;
  createdAt: Date;
  updatedAt: Date;
}

const RefundRequestSchema = new Schema<IRefundRequest>(
  {
    workspaceId:     { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    paymentId:       { type: Schema.Types.ObjectId, ref: 'BillingPayment', required: true },
    amountMinor:     { type: Number, default: null, min: 1 },
    currency:        { type: String, required: true },
    reason:          { type: String, required: true, trim: true, maxlength: 1000 },
    requestedBy:     { type: String, required: true },
    requestedByName: String,
    status:          { type: String, enum: REFUND_REQUEST_STATUSES, default: 'open' },
    superadminNote:  { type: String, trim: true, maxlength: 1000 },
    decidedBy:       String,
    decidedAt:       Date,
    refundId:        String,
    refundedMinor:   Number,
  },
  { timestamps: true }
);

// One open request per payment.
RefundRequestSchema.index({ paymentId: 1 }, { name: 'one_open_request_per_payment', unique: true, partialFilterExpression: { status: 'open' } });
RefundRequestSchema.index({ status: 1, createdAt: -1 });

export default mongoose.model<IRefundRequest>('RefundRequest', RefundRequestSchema);
