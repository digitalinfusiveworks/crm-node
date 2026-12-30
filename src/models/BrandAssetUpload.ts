import mongoose, { Schema } from "mongoose";
const id = Schema.Types.ObjectId;
const schema = new Schema(
  {
    workspaceId: id,
    kitId: id,
    assetId: id,
    purpose: String,
    fileId: id,
    temporaryKey: String,
    sealedKey: String,
    attemptKeys: [String],
    requestedName: String,
    requestedMimeType: String,
    requestedSizeBytes: Number,
    expectedKitRevision: Number,
    expectedAssetRevision: Number,
    state: {
      type: String,
      enum: [
        "Pending",
        "Confirming",
        "Confirmed",
        "Attached",
        "Cancelled",
        "Expired",
      ],
      default: "Pending",
    },
    createdBy: id,
    createdByModel: String,
    expiresAt: Date,
    attachedVersionId: id,
    leaseUntil: Date,
    cleanupLeaseUntil: Date,
    cleanupAttempts: { type: Number, default: 0 },
    lastCleanupError: String,
    storageCleanedAt: Date,
    temporaryCleanedAt: Date,
    cleanupClaim: String,
  },
  { timestamps: true },
);
schema.index({ state: 1, expiresAt: 1, cleanupLeaseUntil: 1 });
export const BrandAssetUpload = mongoose.model<any>("BrandAssetUpload", schema);
