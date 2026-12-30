import mongoose, { Document, Schema } from 'mongoose';

// AI and WhatsApp credits (F12). One account per workspace and resource, shaped like the email credit account:
//   available = planCredits + purchasedCredits - usedCredits - reservedCredits
// planCredits is the monthly allowance (reset each period); purchasedCredits are add-on top-ups (carried over);
// reservedCredits are held by an action that has started but not finished.
export const CREDIT_RESOURCES = ['aiCredits', 'whatsappCredits'] as const;
export type CreditResource = typeof CREDIT_RESOURCES[number];

export interface IUsageCreditAccount extends Document {
  workspaceId: mongoose.Types.ObjectId;
  resource: CreditResource;
  planCredits: number;
  purchasedCredits: number;
  usedCredits: number;
  reservedCredits: number;
  periodStart: Date;
  periodEnd: Date;
}

const UsageCreditAccountSchema = new Schema<IUsageCreditAccount>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    resource: { type: String, enum: CREDIT_RESOURCES, required: true },
    planCredits: { type: Number, required: true, min: 0 },
    purchasedCredits: { type: Number, default: 0, min: 0 },
    usedCredits: { type: Number, default: 0, min: 0 },
    reservedCredits: { type: Number, default: 0, min: 0 },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
  },
  { timestamps: true },
);
UsageCreditAccountSchema.index({ workspaceId: 1, resource: 1 }, { unique: true });

export default mongoose.model<IUsageCreditAccount>('UsageCreditAccount', UsageCreditAccountSchema);
