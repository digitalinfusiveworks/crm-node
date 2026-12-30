import cron from "node-cron";
import { clientModuleWrite } from "../services/clientModuleWrite";
import FileAsset from "../models/FileAsset";
import { ClientDocumentFileLink } from "../models/ClientDocument";
import { deleteObject } from "../services/s3Service";
export async function cleanupContractUploads() {
  const temporary: any[] = await ClientDocumentFileLink.find({
    uploadKey: { $type: "string" },
    createdAt: { $lt: new Date(Date.now() - 86400000) },
  })
    .limit(100)
    .lean();
  for (const link of temporary) {
    const f: any = await FileAsset.findById(link.fileId).lean();
    if (f?.status === "confirmed" && f.key !== link.uploadKey) {
      try {
        await deleteObject(link.uploadKey);
        await ClientDocumentFileLink.updateOne(
          { _id: link._id },
          { $unset: { uploadKey: 1 } },
        );
      } catch {
        /* retry next run */
      }
    }
  }

  const files: any[] = await FileAsset.aggregate([
    {
      $match: {
        module: "contractDocument",
        createdAt: { $lt: new Date(Date.now() - 86400000) },
        status: { $ne: "deleted" },
      },
    },
    {
      $lookup: {
        from: ClientDocumentFileLink.collection.name,
        localField: "_id",
        foreignField: "fileId",
        as: "links",
      },
    },
    {
      $match: { links: { $not: { $elemMatch: { claimedAt: { $ne: null } } } } },
    },
    { $limit: 100 },
    { $project: { links: 0 } },
  ]);
  for (const file of files) {
    let removable = false;
    try {
      await clientModuleWrite(async (session) => {
        const links: any[] = await ClientDocumentFileLink.find({
          fileId: file._id,
        }).session(session ?? null);
        if (links.some((l) => !!l.claimedAt)) return; // Historical claims are protected indefinitely.
        await ClientDocumentFileLink.deleteMany(
          { fileId: file._id },
          { session },
        );
        await FileAsset.updateOne(
          { _id: file._id },
          { $set: { status: "deleted", deletedAt: new Date() } },
          { session },
        );
        removable = true;
      });
      if (removable) await deleteObject(file.key);
    } catch (e: any) {
      console.error("[contract-cleanup]", file._id, e.message);
    }
  }
  // Retry byte deletion for tombstoned unclaimed uploads after a prior S3 failure.
  const tombstones: any[] = await FileAsset.find({
    module: "contractDocument",
    status: "deleted",
  })
    .limit(100)
    .lean();
  for (const f of tombstones)
    if (
      !(await ClientDocumentFileLink.exists({
        fileId: f._id,
        claimedAt: { $ne: null },
      }))
    ) {
      try {
        await deleteObject(f.key);
        await FileAsset.deleteOne({ _id: f._id, status: "deleted" });
      } catch {
        /* next hourly retry */
      }
    }
}
export function startClientDocumentCleanup() {
  return cron.schedule("17 * * * *", () => {
    void cleanupContractUploads().catch((e) =>
      console.error("[contract-cleanup]", e.message),
    );
  });
}
