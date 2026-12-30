import mongoose, { Schema, Document } from 'mongoose';

/** A place a person may work from. It counts only once the owner or an Admin has approved it. */
export interface IWfhPlace extends Document {
  workspaceId: mongoose.Types.ObjectId;
  memberId: mongoose.Types.ObjectId;
  label: string;
  address: string;
  latitude: number;
  longitude: number;
  status: 'pending' | 'approved' | 'rejected';
  reviewNote?: string;
  reviewedBy?: mongoose.Types.ObjectId;
  reviewedAt?: Date;
  createdAt: Date;
}

const WfhPlaceSchema = new Schema<IWfhPlace>({
  workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  memberId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
  label: { type: String, required: true, trim: true, maxlength: 60 },
  address: { type: String, required: true, trim: true, maxlength: 300 },
  latitude: { type: Number, required: true, min: -90, max: 90 },
  longitude: { type: Number, required: true, min: -180, max: 180 },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  reviewNote: { type: String, maxlength: 500 },
  reviewedBy: { type: Schema.Types.ObjectId },
  reviewedAt: { type: Date },
}, { timestamps: true });

WfhPlaceSchema.index({ workspaceId: 1, memberId: 1, status: 1 });

export default mongoose.model<IWfhPlace>('WfhPlace', WfhPlaceSchema);
