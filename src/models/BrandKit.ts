import mongoose, { Schema } from "mongoose";
const objectId = Schema.Types.ObjectId;
const actor = { type: objectId, required: true };
const kitSchema = new Schema(
  {
    workspaceId: actor,
    clientId: actor,
    brandName: { type: String, required: true },
    description: { type: String, default: "" },
    usageNotes: { type: String, default: "" },
    colors: { type: [Schema.Types.Mixed], default: [] },
    fonts: { type: [Schema.Types.Mixed], default: [] },
    referenceLinks: { type: [Schema.Types.Mixed], default: [] },
    primaryLogoAssetId: { type: objectId, default: null },
    revision: { type: Number, default: 0 },
    currentRevisionId: objectId,
    archivedAt: { type: Date, default: null },
    createdBy: actor,
    updatedBy: actor,
    createdByModel: String,
    updatedByModel: String,
  },
  { timestamps: true },
);
kitSchema.index({ workspaceId: 1, clientId: 1 }, { unique: true });
kitSchema.index({ workspaceId: 1, archivedAt: 1, updatedAt: -1, _id: -1 });
export const BrandKit = mongoose.model<any>("BrandKit", kitSchema);
const revisionSchema = new Schema(
  {
    workspaceId: actor,
    kitId: actor,
    revisionNumber: Number,
    profileSnapshot: Schema.Types.Mixed,
    assetEntries: [Schema.Types.Mixed],
    changeType: String,
    changeSummary: String,
    restoredFromRevisionId: objectId,
    actorId: actor,
    actorModel: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
revisionSchema.index(
  { workspaceId: 1, kitId: 1, revisionNumber: 1 },
  { unique: true },
);
export const BrandKitRevision = mongoose.model<any>(
  "BrandKitRevision",
  revisionSchema,
);
