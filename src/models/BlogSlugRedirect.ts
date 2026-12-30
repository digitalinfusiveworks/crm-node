import mongoose, { Document, Schema } from 'mongoose';

/**
 * Remembers the OLD slug of a post that was already public, so the old URL
 * keeps working (301 to the post's current URL) after the slug is edited.
 * We store the post id, not the new slug, so a post renamed A -> B -> C never
 * builds a redirect chain: A and B both resolve straight to C.
 */
export interface IBlogSlugRedirect extends Document {
  slug: string; // the old slug
  post: mongoose.Types.ObjectId;
  createdAt: Date;
}

const BlogSlugRedirectSchema = new Schema<IBlogSlugRedirect>(
  {
    slug: { type: String, required: true, trim: true, lowercase: true, unique: true },
    post: { type: Schema.Types.ObjectId, ref: 'BlogPost', required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export default mongoose.model<IBlogSlugRedirect>('BlogSlugRedirect', BlogSlugRedirectSchema);
