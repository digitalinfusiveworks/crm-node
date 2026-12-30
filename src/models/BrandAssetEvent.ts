import mongoose, { Schema } from "mongoose";
import { BrandKit, BrandKitRevision } from "./BrandKit";
import { BrandAsset, BrandAssetVersion } from "./BrandAsset";
import { BrandAssetUpload } from "./BrandAssetUpload";
import FileAsset from "./FileAsset";
const id = Schema.Types.ObjectId;
const event = new Schema(
  {
    workspaceId: id,
    kitId: id,
    assetId: id,
    versionId: id,
    actorId: id,
    actorModel: String,
    action: String,
    summary: String,
    operationId: String,
    details: Schema.Types.Mixed,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
event.index({ workspaceId: 1, kitId: 1, createdAt: -1, _id: -1 });
export const BrandAssetEvent = mongoose.model<any>("BrandAssetEvent", event);
const operation = new Schema(
  {
    workspaceId: id,
    actorId: id,
    key: String,
    requestHash: String,
    response: Schema.Types.Mixed,
  },
  { timestamps: true },
);
operation.index({ workspaceId: 1, actorId: 1, key: 1 }, { unique: true });
export const BrandAssetOperation = mongoose.model<any>(
  "BrandAssetOperation",
  operation,
);
export async function initializeBrandAssets() {
  await Promise.all(
    [
      BrandKit,
      BrandKitRevision,
      BrandAsset,
      BrandAssetVersion,
      BrandAssetUpload,
      BrandAssetEvent,
      BrandAssetOperation,
      FileAsset,
    ].map((m) => m.init()),
  );
}
