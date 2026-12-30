import mongoose, { Document, Schema } from 'mongoose';

/** One Amazon SES tenant per workspace, so one customer's bad sending cannot stop everyone's. See services/sesTenants.ts. */
export interface IEmailTenant extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  /** What the tenant may send with. Set only once SES has everything; if it changes, the links are made again. */
  resources: string;
  /** SES stopped this workspace's sending because of its bounces or complaints. */
  pausedAt?: Date | null;
}
const S = new Schema<IEmailTenant>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    name: { type: String, required: true },
    resources: { type: String, default: '' },
    pausedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
export default mongoose.model<IEmailTenant>('EmailTenant', S);
