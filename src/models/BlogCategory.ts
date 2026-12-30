import mongoose, { Document, Schema } from 'mongoose';
import { attachSeoHooks } from '../services/seoVisibility/hooks';

export interface IBlogCategory extends Document {
  name: string;
  slug: string;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const BlogCategorySchema = new Schema<IBlogCategory>(
  {
    name: { type: String, required: true, trim: true, unique: true },
    slug: { type: String, required: true, trim: true, lowercase: true, unique: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
  },
  { timestamps: true }
);

attachSeoHooks(BlogCategorySchema, 'blog'); // a renamed / re-slugged category changes the sitemap file names: regenerate

export default mongoose.model<IBlogCategory>('BlogCategory', BlogCategorySchema);