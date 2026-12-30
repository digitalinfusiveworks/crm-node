import mongoose, { Document, Schema } from 'mongoose';

export interface IPolicy extends Document {
  workspaceId: mongoose.Types.ObjectId;
  title:       string;
  category:    string; // free-text, admin-entered — used to group policies on the member side
  content:     string;
  isActive:    boolean;
  version:     number; // bumped whenever title/category/content changes — forces re-acknowledgment
  createdBy:   mongoose.Types.ObjectId;
  createdAt:   Date;
  updatedAt:   Date;
}

const PolicySchema = new Schema<IPolicy>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title:       { type: String, required: true, trim: true },
    category:    { type: String, required: true, trim: true },
    content:     { type: String, required: true },
    isActive:    { type: Boolean, default: true },
    version:     { type: Number, default: 1 },
    createdBy:   { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

PolicySchema.index({ workspaceId: 1, category: 1 });

export default mongoose.model<IPolicy>('Policy', PolicySchema);
