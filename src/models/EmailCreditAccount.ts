import mongoose, { Document, Schema } from 'mongoose';

// Email credits belong to the WORKSPACE (one account per owner User), never to
// individual team members. 1 recipient = 1 credit.
//
//   available = planCredits + purchasedCredits - usedCredits - reservedCredits
//
// planCredits    — the monthly allowance; reset every period, no rollover.
// purchasedCredits — top-ups (SuperAdmin adjustments today, paid top-ups once
//                  billing exists). Carry over between periods; only the part
//                  actually spent beyond the plan allowance is deducted at
//                  period rollover.
// usedCredits    — consumed this period.
// reservedCredits — held by queued emails that haven't been sent yet.
//
// Periods roll over lazily (services/emailCreditService.ensureCurrentPeriod),
// the first time the account is touched after periodEnd — no cron needed.
export interface IEmailCreditAccount extends Document {
  workspaceId: mongoose.Types.ObjectId;
  planCredits: number;
  purchasedCredits: number;
  usedCredits: number;
  reservedCredits: number;
  periodStart: Date;
  periodEnd: Date;
  /** Low-credit warning thresholds (percent remaining) already sent this period. */
  warningsSent: number[];
  createdAt: Date;
  updatedAt: Date;
}

const EmailCreditAccountSchema = new Schema<IEmailCreditAccount>(
  {
    workspaceId:      { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    planCredits:      { type: Number, required: true, min: 0 },
    purchasedCredits: { type: Number, default: 0, min: 0 },
    usedCredits:      { type: Number, default: 0, min: 0 },
    reservedCredits:  { type: Number, default: 0, min: 0 },
    periodStart:      { type: Date, required: true },
    periodEnd:        { type: Date, required: true },
    warningsSent:     { type: [Number], default: [] },
  },
  { timestamps: true }
);

export default mongoose.model<IEmailCreditAccount>('EmailCreditAccount', EmailCreditAccountSchema);
