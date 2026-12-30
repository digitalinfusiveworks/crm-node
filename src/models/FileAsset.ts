import mongoose, { Document, Schema } from 'mongoose';
import { FILE_MODULE_KEYS, FileModule } from '../config/fileUploads';

/**
 * One record per uploaded object, regardless of which feature it belongs to.
 * `status` tracks the presigned-URL lifecycle: a URL that's issued but never
 * actually used to PUT a file stays `pending` forever rather than looking
 * like a real, usable file — only `confirmUpload` (after a HeadObject check
 * against S3) flips it to `confirmed`.
 */
export interface IFileAsset extends Document {
  workspaceId:     mongoose.Types.ObjectId;
  module:          FileModule;
  entityId?:       mongoose.Types.ObjectId | null;
  // Denormalised so "every file in this project" is ONE indexed query.
  // Without it, listing a project's files means finding its tasks first and
  // then querying files by that id list — two round trips that get worse as
  // the project grows.
  projectId?:      mongoose.Types.ObjectId | null;
  description?:    string;
  label?:          string;
  // Reserved. Virus scanning is not built in v1; naming the field now means
  // adding it later doesn't touch the model.
  scanStatus?:     'pending' | 'clean' | 'infected' | null;
  bucket:          string;
  key:             string;
  originalName:    string;
  mimeType:        string;
  sizeBytes:       number;
  uploadedBy:      mongoose.Types.ObjectId;
  uploadedByModel: 'User' | 'TeamMember';
  status:          'pending' | 'confirmed' | 'deleted';
  deletedAt?:      Date | null;
  /** Who removed it (User or TeamMember id, matching deletedByModel). */
  deletedBy?:      mongoose.Types.ObjectId | null;
  deletedByModel?: 'User' | 'TeamMember' | null;
  createdAt:       Date;
  updatedAt:       Date;
}

const FileAssetSchema = new Schema<IFileAsset>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    module:      { type: String, enum: FILE_MODULE_KEYS, required: true },
    entityId:    { type: Schema.Types.ObjectId, default: null },
    projectId:   { type: Schema.Types.ObjectId, ref: 'Project', default: null },
    description: { type: String, trim: true },
    label:       { type: String, trim: true },
    scanStatus:  { type: String, enum: ['pending', 'clean', 'infected', null], default: null },
    bucket:      { type: String, required: true },
    key:         { type: String, required: true, unique: true },
    originalName: { type: String, required: true, trim: true },
    mimeType:     { type: String, required: true },
    sizeBytes:    { type: Number, required: true, default: 0 },
    uploadedBy:      { type: Schema.Types.ObjectId, required: true, refPath: 'uploadedByModel' },
    uploadedByModel: { type: String, enum: ['User', 'TeamMember'], default: 'User' },
    status: { type: String, enum: ['pending', 'confirmed', 'deleted'], default: 'pending' },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: Schema.Types.ObjectId, default: null },
    deletedByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
  },
  { timestamps: true }
);

FileAssetSchema.index({ workspaceId: 1, module: 1, entityId: 1 });
FileAssetSchema.index({ workspaceId: 1, status: 1 });
FileAssetSchema.index({ workspaceId: 1, projectId: 1, status: 1, createdAt: -1 });
// Backs the fileCleanup reaper for unclaimed comment attachments.
FileAssetSchema.index({ status: 1, module: 1, entityId: 1, createdAt: 1 });

export default mongoose.model<IFileAsset>('FileAsset', FileAssetSchema);
