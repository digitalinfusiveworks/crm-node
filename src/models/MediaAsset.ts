import mongoose, { Schema, Document } from 'mongoose';

/** An image uploaded from the admin panel for blog / glossary covers. The bytes live in S3. */
export interface IMediaAsset extends Document {
  key: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
  /** SHA-256 of the ORIGINAL file, set by scripts/upload-cover-images.ts so re-runs never upload the same picture twice. */
  contentHash?: string;
  createdAt: Date;
}

const MediaAssetSchema = new Schema<IMediaAsset>(
  {
    key: { type: String, required: true },
    fileName: { type: String, required: true, maxlength: 200 },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    width: { type: Number, default: 0 },
    height: { type: Number, default: 0 },
    contentHash: { type: String },
  },
  { timestamps: true },
);
MediaAssetSchema.index({ createdAt: -1 });
MediaAssetSchema.index({ contentHash: 1 }, { sparse: true });

export default mongoose.model<IMediaAsset>('MediaAsset', MediaAssetSchema);
