import mongoose, { Document, Schema } from 'mongoose';
import { attachSeoHooks } from '../services/seoVisibility/hooks';

export type GlossaryTermStatus = 'draft' | 'scheduled' | 'published';

export interface IGlossaryTerm extends Document {
  title: string;
  slug: string; // unique, url-safe, auto-derived from title unless overridden
  subtitle?: string; // dek / standfirst shown under the H1
  excerpt: string; // short summary used on listing cards + as a meta description fallback
  content: string; // rich HTML from the editor
  coverImage?: { url: string; alt: string };
  category?: mongoose.Types.ObjectId; // ref GlossaryCategory — chosen from the managed list
  tags: string[];
  status: GlossaryTermStatus;
  seo: {
    title?: string;
    description?: string;
    focusKeyword?: string;
  };
  wordCount: number;
  readingTime: number; // minutes, derived from wordCount
  publishedAt?: Date;
  scheduledAt?: Date;
  createdBy: mongoose.Types.ObjectId; // SuperAdmin who created it
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

// Same shape as BlogPost, minus `author` — glossary entries aren't bylined
// the way blog posts are (see CLAUDE.md / blog module for the sibling shape).
const GlossaryTermSchema = new Schema<IGlossaryTerm>(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true, lowercase: true, unique: true },
    subtitle: { type: String, trim: true },
    excerpt: { type: String, trim: true, default: '' },
    content: { type: String, default: '' },
    coverImage: {
      url: { type: String, trim: true },
      alt: { type: String, trim: true },
    },
    category: { type: Schema.Types.ObjectId, ref: 'GlossaryCategory' },
    tags: [{ type: String, trim: true }],
    status: { type: String, enum: ['draft', 'scheduled', 'published'], default: 'draft', index: true },
    seo: {
      title: { type: String, trim: true },
      description: { type: String, trim: true },
      focusKeyword: { type: String, trim: true },
    },
    wordCount: { type: Number, default: 0 },
    readingTime: { type: Number, default: 0 },
    publishedAt: { type: Date },
    scheduledAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin' },
  },
  { timestamps: true }
);

GlossaryTermSchema.index({ status: 1, publishedAt: -1 });
GlossaryTermSchema.index({ title: 'text', excerpt: 'text', content: 'text' });

attachSeoHooks(GlossaryTermSchema, 'glossary'); // keeps sitemap.xml / llms.txt fresh when content changes

export default mongoose.model<IGlossaryTerm>('GlossaryTerm', GlossaryTermSchema);