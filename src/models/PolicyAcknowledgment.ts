import mongoose, { Document, Schema } from 'mongoose';

export interface IPolicyAcknowledgment extends Document {
  workspaceId:    mongoose.Types.ObjectId;
  policyId:       mongoose.Types.ObjectId;
  teamMemberId:   mongoose.Types.ObjectId;
  policyVersion:  number; // which version of the policy this ack covers
  acknowledgedAt: Date;
}

const PolicyAcknowledgmentSchema = new Schema<IPolicyAcknowledgment>(
  {
    workspaceId:    { type: Schema.Types.ObjectId, ref: 'User', required: true },
    policyId:       { type: Schema.Types.ObjectId, ref: 'Policy', required: true },
    teamMemberId:   { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    policyVersion:  { type: Number, default: 1 },
    acknowledgedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

// One ack record per member per policy — re-acknowledging an updated version
// updates this record in place (policyVersion + acknowledgedAt) rather than inserting a new row.
PolicyAcknowledgmentSchema.index({ policyId: 1, teamMemberId: 1 }, { unique: true });

export default mongoose.model<IPolicyAcknowledgment>('PolicyAcknowledgment', PolicyAcknowledgmentSchema);
