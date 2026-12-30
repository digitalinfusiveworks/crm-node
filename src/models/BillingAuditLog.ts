import mongoose, { Document, Schema, Types } from 'mongoose';

/** Every money- or access-affecting billing action, with who did it and before/after. */
export interface IBillingAuditLog extends Document {
  workspaceId?: Types.ObjectId;
  actor: string;          // 'system' | 'owner:<id>' | 'superadmin:<id>' | 'webhook:<gateway>'
  action: string;         // e.g. 'subscription.override', 'payment.refund', 'plan.price_added'
  targetType?: string;    // 'Subscription' | 'BillingPayment' | 'Plan' | 'PaymentGatewayConfig' | 'PlatformBillingProfile'
  targetId?: string;
  before?: any;
  after?: any;
  note?: string;
  createdAt: Date;
}

const BillingAuditLogSchema = new Schema<IBillingAuditLog>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    actor:       { type: String, required: true },
    action:      { type: String, required: true },
    targetType:  String,
    targetId:    String,
    before:      Schema.Types.Mixed,
    after:       Schema.Types.Mixed,
    note:        String,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

BillingAuditLogSchema.index({ createdAt: -1 });

export default mongoose.model<IBillingAuditLog>('BillingAuditLog', BillingAuditLogSchema);
