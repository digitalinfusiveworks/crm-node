import mongoose, { Document, Schema } from 'mongoose';
import { CREDIT_RESOURCES, CreditResource } from './UsageCreditAccount';

// Append-only history of what moved an AI / WhatsApp balance (F12): "each use appears in the ledger".
export const USAGE_CREDIT_TX = ['PLAN_ALLOCATION', 'RESERVED', 'CONSUMED', 'RELEASED', 'PURCHASED', 'EXPIRED', 'ADJUSTMENT'] as const;
export type UsageCreditTx = typeof USAGE_CREDIT_TX[number];

export interface IUsageCreditLedger extends Document {
  workspaceId: mongoose.Types.ObjectId;
  resource: CreditResource;
  type: UsageCreditTx;
  amount: number;
  balanceAfter: number;
  reference?: string | null;
  description?: string | null;
  createdAt: Date;
}

const UsageCreditLedgerSchema = new Schema<IUsageCreditLedger>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    resource: { type: String, enum: CREDIT_RESOURCES, required: true },
    type: { type: String, enum: USAGE_CREDIT_TX, required: true },
    amount: { type: Number, required: true },
    balanceAfter: { type: Number, required: true },
    reference: { type: String, default: null },
    description: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
UsageCreditLedgerSchema.index({ workspaceId: 1, resource: 1, createdAt: -1 });

export default mongoose.model<IUsageCreditLedger>('UsageCreditLedger', UsageCreditLedgerSchema);
