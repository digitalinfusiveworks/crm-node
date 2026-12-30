import mongoose, { Document, Schema } from 'mongoose';

export interface IMarketingMedia extends Document {
  workspaceId: mongoose.Types.ObjectId;
  storageKey: string;
  bucket: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'video';
  width?: number | null;
  height?: number | null;
  durationSec?: number | null;
  checksum?: string | null;
  altText?: string;
  /** pending = upload URL issued · ready = verified in storage · rejected = failed validation · deleted = removed */
  status: 'pending' | 'ready' | 'rejected' | 'deleted';
  rejectReason?: string | null;
  /** Reserved: virus scanning is not built. The field exists so adding it later needs no migration. */
  scanStatus: 'not_scanned' | 'clean' | 'infected';
  uploadedBy?: mongoose.Types.ObjectId | null;
  uploadedByModel?: 'User' | 'TeamMember' | null;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const MarketingMediaSchema = new Schema<IMarketingMedia>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    storageKey: { type: String, required: true, unique: true },
    bucket: { type: String, required: true },
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    kind: { type: String, enum: ['image', 'video'], required: true },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    durationSec: { type: Number, default: null },
    checksum: { type: String, default: null },
    altText: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'ready', 'rejected', 'deleted'], default: 'pending' },
    rejectReason: { type: String, default: null },
    scanStatus: { type: String, enum: ['not_scanned', 'clean', 'infected'], default: 'not_scanned' },
    uploadedBy: { type: Schema.Types.ObjectId, default: null },
    uploadedByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
MarketingMediaSchema.index({ workspaceId: 1, createdAt: -1 });
MarketingMediaSchema.index({ workspaceId: 1, status: 1, createdAt: -1 });

export default mongoose.model<IMarketingMedia>('MarketingMedia', MarketingMediaSchema);
