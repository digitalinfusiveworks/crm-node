import mongoose, { Schema, Document } from 'mongoose';

/** What happened to a saved WFH location and who did it. Kept for good, also after the location is removed. */
export interface IWfhPlaceHistory extends Document {
  workspaceId: mongoose.Types.ObjectId;
  memberId: mongoose.Types.ObjectId;
  placeId: mongoose.Types.ObjectId;
  label: string;
  address: string;
  action: 'added' | 'edited' | 'approved' | 'rejected' | 'withdrawn' | 'removed';
  note?: string;
  actorId?: mongoose.Types.ObjectId;
  at: Date;
}

const WfhPlaceHistorySchema = new Schema<IWfhPlaceHistory>({
  workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  memberId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
  placeId: { type: Schema.Types.ObjectId, ref: 'WfhPlace', required: true },
  label: { type: String, required: true },
  address: { type: String, required: true },
  action: { type: String, enum: ['added', 'edited', 'approved', 'rejected', 'withdrawn', 'removed'], required: true },
  note: { type: String, maxlength: 500 },
  actorId: { type: Schema.Types.ObjectId },
  at: { type: Date, required: true },
});

WfhPlaceHistorySchema.index({ workspaceId: 1, memberId: 1, at: -1 });
WfhPlaceHistorySchema.index({ placeId: 1 });

export default mongoose.model<IWfhPlaceHistory>('WfhPlaceHistory', WfhPlaceHistorySchema);
