import mongoose, { Document, Schema } from 'mongoose';

// Append-only history of every change to a workspace's email credit balance.
// Reservations/releases of in-flight emails are tracked on EmailOutbox.creditStatus
// (they're transient); the ledger records what actually moved the balance.
export const EMAIL_CREDIT_TRANSACTION_TYPES = [
  'PLAN_ALLOCATION',    // monthly allowance granted (account created / period rolled over)
  'EMAIL_CONSUMED',     // an email was sent (amount = -1)
  'EMAIL_VERIFICATION', // an address was checked with SES (amount = -N)
  'CREDIT_ADJUSTMENT',  // SuperAdmin top-up / correction (amount = ±N)
  'CREDIT_EXPIRED',     // unused plan credits dropped at period rollover
] as const;
export type EmailCreditTransactionType = typeof EMAIL_CREDIT_TRANSACTION_TYPES[number];

export interface IEmailCreditLedger extends Document {
  workspaceId: mongoose.Types.ObjectId;
  type: EmailCreditTransactionType;
  amount: number;
  balanceAfter: number;
  category?: string | null;
  emailType?: string | null;
  outboxId?: mongoose.Types.ObjectId | null;
  description?: string | null;
  createdById?: mongoose.Types.ObjectId | null;
  createdByModel?: 'SuperAdmin' | 'System' | null;
  createdAt: Date;
}

const EmailCreditLedgerSchema = new Schema<IEmailCreditLedger>(
  {
    workspaceId:  { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type:         { type: String, enum: EMAIL_CREDIT_TRANSACTION_TYPES, required: true },
    amount:       { type: Number, required: true },
    balanceAfter: { type: Number, required: true },
    category:     { type: String, default: null },
    emailType:    { type: String, default: null },
    outboxId:     { type: Schema.Types.ObjectId, ref: 'EmailOutbox', default: null },
    description:  { type: String, default: null },
    createdById:  { type: Schema.Types.ObjectId, default: null },
    createdByModel: { type: String, enum: ['SuperAdmin', 'System', null], default: 'System' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

EmailCreditLedgerSchema.index({ workspaceId: 1, createdAt: -1 });
EmailCreditLedgerSchema.index({ workspaceId: 1, type: 1, createdAt: -1 });

export default mongoose.model<IEmailCreditLedger>('EmailCreditLedger', EmailCreditLedgerSchema);
