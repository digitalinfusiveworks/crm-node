import mongoose, { Document, Schema } from 'mongoose';

export interface IBlogAuthor extends Document {
  name: string;
  position: string; // e.g. "Editor", "Senior Writer" — shown under the name on the post

  avatarUrl?: string;
 
  avatarKey?: string;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const BlogAuthorSchema = new Schema<IBlogAuthor>(
  {
    name: { type: String, required: true, trim: true, unique: true },
    position: { type: String, required: true, trim: true },
    avatarUrl: { type: String, trim: true },
    avatarKey: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
  },
  { timestamps: true }
);

export default mongoose.model<IBlogAuthor>('BlogAuthor', BlogAuthorSchema);