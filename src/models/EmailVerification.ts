import mongoose, { Document, Schema } from 'mongoose';

/**
 * Cached answer of SES Email Validation for one address, shared by every workspace (the answer is about the address,
 * not about who asked). AWS charges per call, so the same address is not asked again until the row expires.
 */
export const EMAIL_VERIFICATION_CACHE_DAYS = 30;

export interface IEmailVerification extends Document {
  address: string;
  status: 'deliverable' | 'risky' | 'undeliverable';
  disposable: boolean;
  roleAddress: boolean;
  randomInput: boolean;
  checkedAt: Date;
}

const S = new Schema<IEmailVerification>(
  {
    address: { type: String, required: true, lowercase: true, trim: true, unique: true },
    status: { type: String, enum: ['deliverable', 'risky', 'undeliverable'], required: true },
    disposable: { type: Boolean, default: false },
    roleAddress: { type: Boolean, default: false },
    randomInput: { type: Boolean, default: false },
    checkedAt: { type: Date, required: true, index: { expireAfterSeconds: EMAIL_VERIFICATION_CACHE_DAYS * 86_400 } },
  },
  { versionKey: false },
);

export default mongoose.model<IEmailVerification>('EmailVerification', S);
