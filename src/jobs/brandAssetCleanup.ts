import crypto from "crypto";
import FileAsset from "../models/FileAsset";
import { BrandAssetUpload } from "../models/BrandAssetUpload";
import { BrandAssetVersion } from "../models/BrandAsset";
import { deleteObject } from "../services/s3Service";
import { withJobLogging } from '../services/errorLogService';
export async function runBrandAssetCleanup() {
  const now = new Date(),
    old = new Date(Date.now() - 86400000);
  for (let i = 0; i < 100; i++) {
    const claim = crypto.randomUUID();
    const u: any = await BrandAssetUpload.findOneAndUpdate(
      {
        createdAt: { $lt: old },
        expiresAt: { $lt: now },
        $and: [
          {
            $or: [
              { cleanupLeaseUntil: { $exists: false } },
              { cleanupLeaseUntil: null },
              { cleanupLeaseUntil: { $lt: now } },
            ],
          },
          {
            $or: [
              {
                state: {
                  $in: ["Pending", "Confirmed", "Cancelled", "Expired"],
                },
                storageCleanedAt: null,
              },
              {
                state: "Confirming",
                leaseUntil: { $lt: now },
                storageCleanedAt: null,
              },
              { state: "Attached", temporaryCleanedAt: null },
            ],
          },
        ],
      },
      {
        $set: {
          cleanupLeaseUntil: new Date(Date.now() + 300000),
          cleanupClaim: claim,
        },
        $inc: { cleanupAttempts: 1 },
      },
      { returnDocument: 'after' },
    );
    if (!u) break;
    try {
      if (u.state !== "Attached") {
        const expired = await BrandAssetUpload.updateOne(
          { _id: u._id, cleanupClaim: claim, state: u.state },
          { $set: { state: "Expired" } },
        );
        if (expired.modifiedCount !== 1) continue;
      }
      const referenced = await BrandAssetVersion.exists({
        workspaceId: u.workspaceId,
        fileId: u.fileId,
      });
      if (u.state !== "Attached" && referenced)
        throw Error("File is referenced; cleanup refused.");
      const keys = new Set<string>([
        u.temporaryKey,
        ...(u.attemptKeys || []),
        ...(u.sealedKey ? [u.sealedKey] : []),
      ]);
      for (const key of keys) {
        if (u.state === "Attached" && key === u.sealedKey) continue;
        await deleteObject(key);
      }
      if (u.state !== "Attached")
        await FileAsset.updateOne(
          { _id: u.fileId, workspaceId: u.workspaceId, module: "brandAsset" },
          { $set: { status: "deleted", deletedAt: new Date() } },
        );
      await BrandAssetUpload.updateOne(
        { _id: u._id, cleanupClaim: claim },
        {
          $set: {
            ...(u.state === "Attached"
              ? { temporaryCleanedAt: new Date() }
              : { storageCleanedAt: new Date() }),
            lastCleanupError: "",
          },
          $unset: { cleanupLeaseUntil: 1, cleanupClaim: 1 },
        },
      );
    } catch (e: any) {
      await BrandAssetUpload.updateOne(
        { _id: u._id, cleanupClaim: claim },
        {
          $set: {
            lastCleanupError: "Storage cleanup failed; retry scheduled.",
            cleanupLeaseUntil: new Date(
              Date.now() +
                Math.min(
                  86400000,
                  60000 * 2 ** Math.min(u.cleanupAttempts, 10),
                ),
            ),
          },
        },
      );
      console.error(
        "[brand-assets cleanup]",
        u._id,
        "Cleanup failed; retry scheduled.",
      );
    }
  }
}
export function startBrandAssetCleanup() {
  const run = () =>
    runBrandAssetCleanup().catch(() =>
      console.error("[brand-assets cleanup] Worker failed."),
    );
  void run();
  const timer = setInterval(withJobLogging('brandAssetCleanup', run), 15 * 60000);
  timer.unref();
  return timer;
}
