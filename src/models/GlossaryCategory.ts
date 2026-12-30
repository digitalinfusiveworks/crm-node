import mongoose, { Document, Schema } from 'mongoose';
import { attachSeoHooks } from '../services/seoVisibility/hooks';

export interface IGlossaryCategory extends Document {
  name: string;
  slug: string;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const GlossaryCategorySchema = new Schema<IGlossaryCategory>(
  {
    name: { type: String, required: true, trim: true, unique: true },
    slug: { type: String, required: true, trim: true, lowercase: true, unique: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
  },
  { timestamps: true }
);

attachSeoHooks(GlossaryCategorySchema, 'glossary'); // a renamed / re-slugged category changes the sitemap file names: regenerate

export default mongoose.model<IGlossaryCategory>('GlossaryCategory', GlossaryCategorySchema);