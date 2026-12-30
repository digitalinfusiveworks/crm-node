import mongoose, { Document, Schema } from 'mongoose';

/**
 * Crawler / AI-visibility configuration. One document (key 'default') holds the LIVE (published) config and the
 * working DRAFT. Every publish also writes an immutable SeoVisibilityRevision so any version can be restored.
 */
export type AgentPolicy = 'default' | 'allow' | 'block';

export interface SeoVisibilityConfigShape {
  robots: {
    sharedDisallow: string[];
    agents: Record<string, AgentPolicy>;
  };
  llms: {
    enabled: boolean;
    summary: string;
    maxLinks: number;
    sections: Array<{ title: string; paths?: string[]; prefix?: string }>;
    resourceHubs: Array<{ path: string; label: string; description: string }>;
    featuredTools: Array<{ slug: string; label: string; description: string }>;
    includeFull: boolean;
  };
  sitemap: {
    /** path -> reason. Excluded pages never appear in the sitemap. */
    excludePaths: Record<string, string>;
    /** Extra public paths (e.g. a new marketing page) added without a code deploy. */
    extraPaths: string[];
  };
}

export interface ISeoVisibility extends Document {
  key: string;
  published: SeoVisibilityConfigShape;
  publishedVersion: number;
  publishedAt?: Date;
  publishedBy?: mongoose.Types.ObjectId;
  draft?: SeoVisibilityConfigShape | null;
  draftUpdatedBy?: mongoose.Types.ObjectId;
  draftUpdatedAt?: Date;
  draftBaseVersion?: number;
  /** Regeneration bookkeeping — the durable "outbox": hooks set dirtyAt, the worker clears it. */
  dirtyAt?: Date;
  dirtyReasons: string[];
  lastGeneratedAt?: Date;
  lastGenerationOk: boolean;
  lastGenerationError?: string;
  activeGeneration: number;
  /** Which generator shape produced the active files (see GENERATOR_VERSION in services/seoVisibility/build.ts). */
  generatorVersion?: number;
}

const SeoVisibilitySchema = new Schema<ISeoVisibility>(
  {
    key: { type: String, default: 'default', unique: true },
    published: { type: Schema.Types.Mixed, required: true },
    publishedVersion: { type: Number, default: 1 },
    publishedAt: Date,
    publishedBy: { type: Schema.Types.ObjectId },
    draft: { type: Schema.Types.Mixed, default: null },
    draftUpdatedBy: { type: Schema.Types.ObjectId },
    draftUpdatedAt: Date,
    draftBaseVersion: Number,
    dirtyAt: Date,
    dirtyReasons: { type: [String], default: [] },
    lastGeneratedAt: Date,
    lastGenerationOk: { type: Boolean, default: true },
    lastGenerationError: String,
    activeGeneration: { type: Number, default: 0 },
    generatorVersion: { type: Number, default: 0 },
  },
  { timestamps: true, minimize: false }
);

export default mongoose.model<ISeoVisibility>('SeoVisibility', SeoVisibilitySchema);
