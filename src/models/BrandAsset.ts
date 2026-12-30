import mongoose, { Schema } from "mongoose";
const id = Schema.Types.ObjectId;
const schema = new Schema(
  {
    workspaceId: id,
    kitId: id,
    clientId: id,
    title: String,
    category: String,
    variation: String,
    customVariation: String,
    description: String,
    tags: [String],
    licenseNotes: String,
    sourceUrl: String,
    currentVersionId: id,
    nextVersionNumber: { type: Number, default: 1 },
    revision: { type: Number, default: 1 },
    archivedAt: { type: Date, default: null },
    createdBy: id,
    updatedBy: id,
    createdByModel: String,
    updatedByModel: String,
  },
  { timestamps: true },
);
schema.index({
  workspaceId: 1,
  kitId: 1,
  archivedAt: 1,
  updatedAt: -1,
  _id: -1,
});
export const BrandAsset = mongoose.model<any>("BrandAsset", schema);
const versionSchema = new Schema(
  {
    workspaceId: id,
    kitId: id,
    assetId: id,
    versionNumber: Number,
    fileId: id,
    originalName: String,
    mimeType: String,
    sizeBytes: Number,
    objectETag: String,
    changeNote: String,
    status: {
      type: String,
      enum: ["Draft", "Approved", "Deprecated"],
      default: "Draft",
    },
    approvedBy: id,
    approvedAt: Date,
    createdBy: id,
    createdByModel: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
versionSchema.index(
  { workspaceId: 1, assetId: 1, versionNumber: 1 },
  { unique: true },
);
versionSchema.index({ fileId: 1 });
export const BrandAssetVersion = mongoose.model<any>(
  "BrandAssetVersion",
  versionSchema,
);
