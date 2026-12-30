import mongoose, { Document, Schema } from 'mongoose';
import { attachSeoHooks } from '../services/seoVisibility/hooks';

export type BlogPostStatus = 'draft' | 'scheduled' | 'published';

export interface IBlogPost extends Document {
  title: string;
  slug: string; // unique, url-safe, auto-derived from title unless overridden
  subtitle?: string; // dek / standfirst shown under the H1
  excerpt: string; // short summary used on listing cards + as a meta description fallback
  content: string; // rich HTML from the editor
  coverImage?: { url: string; alt: string };
  author: mongoose.Types.ObjectId; // ref BlogAuthor — chosen from the managed list; position/avatar come along via populate
  category?: mongoose.Types.ObjectId; // ref BlogCategory — chosen from the managed list
  tags: string[];
  status: BlogPostStatus;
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

const BlogPostSchema = new Schema<IBlogPost>(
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
    author: { type: Schema.Types.ObjectId, ref: 'BlogAuthor', required: true },
    category: { type: Schema.Types.ObjectId, ref: 'BlogCategory' },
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

BlogPostSchema.index({ status: 1, publishedAt: -1 });
// Scheduled publishing looks up { status: 'scheduled', scheduledAt <= now } every few seconds. This partial index
// only contains scheduled posts (a handful), so that lookup stays instant however large the blog grows.
BlogPostSchema.index({ scheduledAt: 1 }, { partialFilterExpression: { status: 'scheduled' } });
BlogPostSchema.index({ title: 'text', excerpt: 'text', content: 'text' });

attachSeoHooks(BlogPostSchema, 'blog'); // keeps sitemap.xml / llms.txt fresh when content changes

export default mongoose.model<IBlogPost>('BlogPost', BlogPostSchema);