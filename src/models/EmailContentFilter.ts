import mongoose, { Document, Schema } from 'mongoose';

/** The platform's list of words that must never leave in an email. One document (key 'global'); see services/emailContentFilter.ts. */
export interface IEmailContentFilter extends Document {
  key: string;
  enabled: boolean;
  words: string[];
  updatedBy?: mongoose.Types.ObjectId | null;
  updatedAt: Date;
}
const S = new Schema<IEmailContentFilter>(
  {
    key: { type: String, required: true, unique: true, default: 'global' },
    enabled: { type: Boolean, default: true },
    words: { type: [String], default: [] },
    updatedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);
export default mongoose.model<IEmailContentFilter>('EmailContentFilter', S);
