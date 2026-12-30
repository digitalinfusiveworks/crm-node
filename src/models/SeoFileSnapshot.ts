import mongoose, { Document, Schema } from 'mongoose';

/**
 * One generated public file (sitemap.xml, sitemap-blogs.xml, robots.txt, llms.txt …).
 * A whole set is written under a new `generation`, validated, and only then does SeoVisibility.activeGeneration
 * flip to it — readers never see a half-built set, and the previous generation stays as the last known good.
 */
export interface ISeoFileSnapshot extends Document {
  generation: number;
  name: string;
  contentType: string;
  body: string;
  etag: string;
  urlCount: number;
  lastModified: Date;
}

const SeoFileSnapshotSchema = new Schema<ISeoFileSnapshot>(
  {
    generation: { type: Number, required: true },
    name: { type: String, required: true },
    contentType: { type: String, required: true },
    body: { type: String, required: true },
    etag: { type: String, required: true },
    urlCount: { type: Number, default: 0 },
    lastModified: { type: Date, required: true },
  },
  { timestamps: false }
);
SeoFileSnapshotSchema.index({ generation: 1, name: 1 }, { unique: true });

export default mongoose.model<ISeoFileSnapshot>('SeoFileSnapshot', SeoFileSnapshotSchema);
