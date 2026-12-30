import { clientModuleWrite } from "./clientModuleWrite";
import { Request } from "express";
import mongoose from "mongoose";
import crypto from "crypto";
import FileAsset from "../models/FileAsset";
import Client from "../models/Client";
import User from "../models/User";
import TeamMember from "../models/TeamMember";
import { BrandKit, BrandKitRevision } from "../models/BrandKit";
import { BrandAsset, BrandAssetVersion } from "../models/BrandAsset";
import { BrandAssetUpload } from "../models/BrandAssetUpload";
import {
  BrandAssetEvent,
  BrandAssetOperation,
} from "../models/BrandAssetEvent";
import * as auth from "./brandAssetAccess";
import * as rules from "./brandAssetRules";
import * as s3 from "./s3Service";
import { PermissionAction, hasModulePermission } from "../middleware/auth";
const { fail, oid, text, only } = rules;
const actor = (req: Request) => ({
  id: oid((req as any).userId),
  model: (req as any).accountType === "member" ? "TeamMember" : "User",
});
const sid = (v: any) => String(v || "");
const same = (a: any, b: any) => sid(a) === sid(b);
const plain = (v: any) => (v?.toObject ? v.toObject() : v);
const readProfile = (k: any) =>
  Object.fromEntries(
    [...rules.profileKeys, "archivedAt"].map((key) => [key, k[key] ?? null]),
  );
function expected(value: any, actual: number) {
  if (!Number.isSafeInteger(value) || value < 1)
    fail(400, "VALIDATION_ERROR", "Supply the current revision.");
  if (value !== actual)
    fail(
      409,
      "REVISION_CONFLICT",
      "This record changed. Refresh before saving.",
      { currentRevision: actual },
    );
}
export function safeVersion(v: any) {
  if (!v) return null;
  return {
    _id: v._id,
    assetId: v.assetId,
    versionNumber: v.versionNumber,
    originalName: v.originalName,
    mimeType: v.mimeType,
    sizeBytes: v.sizeBytes,
    status: v.status,
    changeNote: v.changeNote,
    createdBy: v.createdBy,
    createdAt: v.createdAt,
    approvedBy: v.approvedBy,
    approvedAt: v.approvedAt,
  };
}
function safeUpload(u: any) {
  return {
    uploadId: u._id,
    state: u.state,
    expiresAt: u.expiresAt,
    attachedVersionId: u.attachedVersionId,
  };
}
function safeAsset(a: any, v?: any) {
  return { ...plain(a), currentVersion: safeVersion(v) };
}
async function mutate(
  req: Request,
  action: PermissionAction,
  keys: string[],
  fn: (session: any, w: any, who: any) => Promise<any>,
) {
  const w = await auth.access(req, action);
  only(req.body, keys);
  const key = text(req.get("Idempotency-Key"), 160, true);
  const who = actor(req);
  const filter = { workspaceId: w, actorId: who.id, key };
  const hash = rules.requestHash({
    method: req.method,
    path: req.path,
    body: req.body,
  });
  const replay = (old: any) => {
    if (old.requestHash !== hash)
      fail(
        409,
        "IDEMPOTENCY_CONFLICT",
        "This operation key was already used with different input.",
      );
    return old.response;
  };
  const previous = await BrandAssetOperation.findOne(filter).lean();
  if (previous) return replay(previous);
  let result: any;
  try {
    await clientModuleWrite(async (session) => {
    const old = await BrandAssetOperation.findOne(filter)
      .session(session ?? null)
      .lean();
    if (old) {
      result = replay(old);
      return;
    }
    result = await fn(session, w, who);
    await BrandAssetOperation.create(
      [{ ...filter, requestHash: hash, response: result }],
      { session },
    );
    });
    return result;
  } catch (e: any) {
    if (e?.code === 11000) {
      const old = await BrandAssetOperation.findOne(filter).lean();
      if (old) return replay(old);
      fail(
        409,
        "CONFLICT",
        "A matching record already exists. Refresh before retrying.",
      );
    }
    throw e;
  }
}
async function currentKit(req: Request, session: any, editable = true) {
  const k = await auth.kit(req, req.params.kitId, session, editable);
  expected(req.body.expectedKitRevision, k.revision);
  return k;
}
async function currentAsset(
  req: Request,
  k: any,
  session: any,
  editable = true,
) {
  const a = await auth.asset(req, k, req.params.assetId, session, editable);
  expected(req.body.expectedAssetRevision, a.revision);
  return a;
}
async function audit(
  req: Request,
  k: any,
  session: any,
  action: string,
  summary: string,
  extra: any = {},
) {
  const who = actor(req);
  await BrandAssetEvent.create(
    [
      {
        workspaceId: k.workspaceId,
        kitId: k._id,
        actorId: who.id,
        actorModel: who.model,
        action,
        summary,
        operationId: req.get("Idempotency-Key"),
        ...extra,
      },
    ],
    { session },
  );
}
async function snapshot(
  req: Request,
  k: any,
  session: any,
  action: string,
  summary: string,
  restoredFromRevisionId?: any,
) {
  const previous = k.revision;
  const assets: any[] = await BrandAsset.find({
    workspaceId: k.workspaceId,
    kitId: k._id,
  })
    .session(session ?? null)
    .lean();
  if (assets.length > 500)
    fail(
      400,
      "KIT_LIMIT",
      "A brand kit supports at most 500 logical assets, including archived assets.",
    );
  const versions: any[] = await BrandAssetVersion.find({
    _id: { $in: assets.map((a) => a.currentVersionId) },
    workspaceId: k.workspaceId,
    kitId: k._id,
  })
    .session(session ?? null)
    .lean();
  const map = new Map(versions.map((v) => [sid(v._id), v]));
  const active = new Map(
    assets.filter((a) => !a.archivedAt).map((a) => [sid(a._id), a]),
  );
  const logo = active.get(sid(k.primaryLogoAssetId));
  if (
    !logo ||
    logo.category !== "Logo" ||
    map.get(sid(logo.currentVersionId))?.status !== "Approved"
  )
    k.primaryLogoAssetId = null;
  k.fonts = k.fonts.map((f: any) => ({
    ...plain(f),
    assetId:
      f.assetId && active.get(sid(f.assetId))?.category === "Font"
        ? f.assetId
        : null,
  }));
  const entries = assets.map((a) => ({
    ...Object.fromEntries(
      ["_id", ...rules.metadataKeys, "currentVersionId", "archivedAt"].map(
        (key) => [key, a[key] ?? null],
      ),
    ),
    status: map.get(sid(a.currentVersionId))?.status || "Draft",
  }));
  const data = {
    workspaceId: k.workspaceId,
    kitId: k._id,
    revisionNumber: previous + 1,
    profileSnapshot: readProfile(k),
    assetEntries: entries,
    changeType: action,
    changeSummary: summary,
    actorId: actor(req).id,
    actorModel: actor(req).model,
    restoredFromRevisionId,
  };
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > 1024 * 1024)
    fail(
      400,
      "SNAPSHOT_LIMIT",
      "This kit exceeds the 1 MiB revision snapshot limit.",
    );
  const revision = await BrandKitRevision.create([data], { session });
  k.revision = previous + 1;
  k.currentRevisionId = revision[0]._id;
  k.updatedBy = actor(req).id;
  k.updatedByModel = actor(req).model;
  const set = plain(k);
  delete set._id;
  delete set.__v;
  const changed = await BrandKit.updateOne(
    { _id: k._id, workspaceId: k.workspaceId, revision: previous },
    { $set: set },
    { session },
  );
  if (changed.modifiedCount !== 1)
    fail(409, "REVISION_CONFLICT", "This kit changed. Refresh before saving.");
  await audit(req, k, session, action, summary);
  return { kitId: k._id, revision: k.revision };
}
async function updateAsset(a: any, session: any, changes: any) {
  const r = await BrandAsset.updateOne(
    { _id: a._id, workspaceId: a.workspaceId, revision: a.revision },
    { $set: changes, $inc: { revision: 1 } },
    { session },
  );
  if (r.modifiedCount !== 1)
    fail(
      409,
      "REVISION_CONFLICT",
      "This asset changed. Refresh before saving.",
    );
}
async function page(
  model: any,
  filter: any,
  query: any,
  sort: any,
  projection?: any,
) {
  const { page, limit } = rules.pagination(query);
  const [items, total] = await Promise.all([
    model
      .find(filter, projection)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    model.countDocuments(filter),
  ]);
  return { items, total, page, limit };
}
async function eligibleIds(req: Request) {
  return Client.find({
    workspaceId: auth.workspace(req),
    isDeleted: { $ne: true },
  }).distinct("_id");
}
export async function clients(req: Request) {
  const w = await auth.access(req);
  const q = rules.pattern(req.query.q);
  const r = await page(
    Client,
    { workspaceId: w, isDeleted: { $ne: true }, companyName: q },
    req.query,
    { companyName: 1, _id: 1 },
    { companyName: 1 },
  );
  const kits: any[] = await BrandKit.find({
    workspaceId: w,
    clientId: { $in: r.items.map((c: any) => c._id) },
  })
    .select("clientId archivedAt")
    .lean();
  return {
    ...r,
    items: r.items.map((c: any) => ({
      ...c,
      kitId: kits.find((k) => same(k.clientId, c._id))?._id || null,
    })),
  };
}
export async function list(req: Request) {
  const w = await auth.access(req),
    ids = await eligibleIds(req);
  const filter: any = {
    workspaceId: w,
    clientId: { $in: ids },
    archivedAt: req.query.archived === "true" ? { $ne: null } : null,
  };
  if (req.query.clientId) {
    await auth.client(req, req.query.clientId);
    filter.clientId = oid(req.query.clientId);
  }
  if (req.query.q) {
    const q = rules.pattern(req.query.q);
    const matching = await Client.find({
      _id: { $in: ids },
      companyName: q,
    }).distinct("_id");
    filter.$or = [{ brandName: q }, { clientId: { $in: matching } }];
  }
  const sortName = req.query.sort || "updated";
  if (!["updated", "name"].includes(String(sortName)))
    fail(400, "VALIDATION_ERROR", "Invalid sort.");
  const r = await page(
    BrandKit,
    filter,
    req.query,
    sortName === "name" ? { brandName: 1, _id: 1 } : { updatedAt: -1, _id: -1 },
  );
  const names: any[] = await Client.find({
    _id: { $in: r.items.map((k: any) => k.clientId) },
    workspaceId: w,
  })
    .select("companyName")
    .lean();
  for (const k of r.items) {
    k.client = names.find((c) => same(c._id, k.clientId));
    const assets: any[] = await BrandAsset.find({
      workspaceId: w,
      kitId: k._id,
      archivedAt: null,
    })
      .select("currentVersionId")
      .lean();
    k.assetCount = assets.length;
    k.approvedCount = await BrandAssetVersion.countDocuments({
      _id: { $in: assets.map((a) => a.currentVersionId) },
      status: "Approved",
    });
  }
  return r;
}
export async function detail(req: Request) {
  await auth.access(req);
  const k = await auth.kit(req, req.params.kitId);
  const c = await auth.client(req, k.clientId);
  const assets: any[] = await BrandAsset.find({
    workspaceId: k.workspaceId,
    kitId: k._id,
    archivedAt: null,
  })
    .select("category currentVersionId")
    .lean();
  return {
    ...plain(k),
    client: { _id: c._id, companyName: c.companyName },
    assetCount: assets.length,
    approvedCount: await BrandAssetVersion.countDocuments({
      _id: { $in: assets.map((a) => a.currentVersionId) },
      status: "Approved",
    }),
  };
}
export async function createKit(req: Request) {
  return mutate(
    req,
    "write",
    ["clientId", "brandName"],
    async (session, w, who) => {
      const c = await auth.client(req, req.body.clientId, session);
      const old = await BrandKit.findOne({
        workspaceId: w,
        clientId: c._id,
      }).session(session ?? null);
      if (old)
        fail(409, "KIT_EXISTS", "A brand kit already exists for this client.", {
          kitId: old._id,
        });
      const rows = await BrandKit.create(
        [
          {
            workspaceId: w,
            clientId: c._id,
            brandName: text(req.body.brandName || c.companyName, 120, true),
            createdBy: who.id,
            updatedBy: who.id,
            createdByModel: who.model,
            updatedByModel: who.model,
          },
        ],
        { session },
      );
      return snapshot(
        req,
        rows[0],
        session,
        "kit-created",
        "Brand kit created.",
      );
    },
  );
}
export async function saveProfile(req: Request) {
  return mutate(
    req,
    "update",
    [...rules.profileKeys, "expectedKitRevision"],
    async (session) => {
      const k = await currentKit(req, session);
      const p = rules.profile(req.body);
      if (p.primaryLogoAssetId) {
        const a = await auth.asset(req, k, p.primaryLogoAssetId, session, true);
        const v = await BrandAssetVersion.findById(a.currentVersionId).session(
          session,
        );
        if (a.category !== "Logo" || v?.status !== "Approved")
          fail(400, "VALIDATION_ERROR", "Choose an approved active logo.");
      }
      for (const f of p.fonts)
        if (f.assetId) {
          const a = await auth.asset(req, k, f.assetId, session, true);
          if (a.category !== "Font")
            fail(
              400,
              "VALIDATION_ERROR",
              "Typography must reference a Font asset.",
            );
        }
      Object.assign(k, p);
      return snapshot(
        req,
        k,
        session,
        "profile-updated",
        "Brand profile, palette, typography or references updated.",
      );
    },
  );
}
export async function archiveKit(req: Request, restore: boolean) {
  return mutate(req, "delete", ["expectedKitRevision"], async (session) => {
    const k = await currentKit(req, session, false);
    k.archivedAt = restore ? null : new Date();
    return snapshot(
      req,
      k,
      session,
      restore ? "kit-restored" : "kit-archived",
      restore ? "Brand kit restored." : "Brand kit archived.",
    );
  });
}
export async function assets(req: Request) {
  await auth.access(req);
  const k = await auth.kit(req, req.params.kitId);
  const f: any = {
    workspaceId: k.workspaceId,
    kitId: k._id,
    archivedAt: req.query.archived === "true" ? { $ne: null } : null,
  };
  if (req.query.category) {
    if (!rules.categories.includes(String(req.query.category)))
      fail(400, "VALIDATION_ERROR", "Invalid category.");
    f.category = req.query.category;
  }
  if (req.query.variation) {
    if (!rules.variations.includes(String(req.query.variation)))
      fail(400, "VALIDATION_ERROR", "Invalid variation.");
    f.variation = req.query.variation;
  }
  if (req.query.q) {
    const q = rules.pattern(req.query.q);
    f.$or = [{ title: q }, { tags: q }];
  }
  if (req.query.tag) f.tags = text(req.query.tag, 40, true);
  if (req.query.status) {
    if (!["Draft", "Approved", "Deprecated"].includes(String(req.query.status)))
      fail(400, "VALIDATION_ERROR", "Invalid status.");
    f.currentVersionId = {
      $in: await BrandAssetVersion.find({
        workspaceId: k.workspaceId,
        kitId: k._id,
        status: req.query.status,
      }).distinct("_id"),
    };
  }
  const r = await page(BrandAsset, f, req.query, { updatedAt: -1, _id: -1 });
  const versions: any[] = await BrandAssetVersion.find({
    _id: { $in: r.items.map((a: any) => a.currentVersionId) },
    workspaceId: k.workspaceId,
  }).lean();
  return {
    ...r,
    items: r.items.map((a: any) =>
      safeAsset(
        a,
        versions.find((v) => same(v._id, a.currentVersionId)),
      ),
    ),
  };
}
export async function assetDetail(req: Request) {
  await auth.access(req);
  const k = await auth.kit(req, req.params.kitId);
  const a = await auth.asset(req, k, req.params.assetId);
  const v = await BrandAssetVersion.findOne({
    _id: a.currentVersionId,
    assetId: a._id,
    workspaceId: k.workspaceId,
  });
  return safeAsset(a, v);
}
async function withAuthorNames(rows: any[], field: string, nameField: string) {
  const ids = rows.map((row) => row[field]).filter(Boolean);
  const [owners, members] = await Promise.all([
    User.find({ _id: { $in: ids } })
      .select("name")
      .lean(),
    TeamMember.find({ _id: { $in: ids } })
      .select("name")
      .lean(),
  ]);
  const names = new Map(
    [...owners, ...members].map((person: any) => [
      sid(person._id),
      person.name,
    ]),
  );
  return rows.map((row) => ({
    ...row,
    [nameField]: names.get(sid(row[field])) || "",
  }));
}
export async function collection(req: Request, kind: string) {
  await auth.access(req);
  const k = await auth.kit(req, req.params.kitId);
  const f: any = { workspaceId: k.workspaceId, kitId: k._id };
  if (kind === "versions") {
    const a = await auth.asset(req, k, req.params.assetId);
    f.assetId = a._id;
    const result = await page(BrandAssetVersion, f, req.query, {
      versionNumber: -1,
    });
    return {
      ...result,
      items: await withAuthorNames(
        result.items.map(safeVersion),
        "createdBy",
        "createdByName",
      ),
    };
  }
  const result =
    kind === "activity"
      ? await page(BrandAssetEvent, f, req.query, { createdAt: -1, _id: -1 })
      : await page(
          BrandKitRevision,
          f,
          req.query,
          { revisionNumber: -1 },
          { profileSnapshot: 0, assetEntries: 0 },
        );
  return {
    ...result,
    items: await withAuthorNames(result.items, "actorId", "actorName"),
  };
}
export async function revision(req: Request) {
  await auth.access(req);
  const k = await auth.kit(req, req.params.kitId);
  const r: any = await BrandKitRevision.findOne({
    _id: oid(req.params.revisionId),
    kitId: k._id,
    workspaceId: k.workspaceId,
  }).lean();
  if (!r) fail(404, "NOT_FOUND", "Revision not found.");
  return r;
}
export async function editAsset(req: Request) {
  return mutate(
    req,
    "update",
    [...rules.metadataKeys, "expectedKitRevision", "expectedAssetRevision"],
    async (session, w, who) => {
      const k = await currentKit(req, session),
        a = await currentAsset(req, k, session);
      const data = rules.metadata(req.body);
      const v = await BrandAssetVersion.findById(a.currentVersionId).session(
        session,
      );
      rules.filePolicy(
        v!.originalName,
        v!.mimeType,
        v!.sizeBytes,
        data.category,
      );
      await updateAsset(a, session, {
        ...data,
        updatedBy: who.id,
        updatedByModel: who.model,
      });
      return snapshot(
        req,
        k,
        session,
        "asset-edited",
        `Asset metadata updated: ${data.title}`,
      );
    },
  );
}
export async function archiveAsset(req: Request, restore: boolean) {
  return mutate(
    req,
    "delete",
    ["expectedKitRevision", "expectedAssetRevision"],
    async (session, w, who) => {
      const k = await currentKit(req, session),
        a = await currentAsset(req, k, session, false);
      await updateAsset(a, session, {
        archivedAt: restore ? null : new Date(),
        updatedBy: who.id,
      });
      return snapshot(
        req,
        k,
        session,
        restore ? "asset-restored" : "asset-archived",
        `${restore ? "Restored" : "Archived"} asset: ${a.title}`,
      );
    },
  );
}
export async function status(req: Request) {
  return mutate(
    req,
    "update",
    ["expectedKitRevision", "expectedAssetRevision", "versionId", "status"],
    async (session, w, who) => {
      const k = await currentKit(req, session),
        a = await currentAsset(req, k, session);
      if (!same(a.currentVersionId, req.body.versionId))
        fail(409, "REVISION_CONFLICT", "The current file version changed.");
      if (!["Approved", "Deprecated"].includes(req.body.status))
        fail(400, "VALIDATION_ERROR", "Select Approved or Deprecated.");
      await BrandAssetVersion.updateOne(
        { _id: a.currentVersionId, assetId: a._id, workspaceId: w },
        {
          $set: {
            status: req.body.status,
            ...(req.body.status === "Approved"
              ? { approvedBy: who.id, approvedAt: new Date() }
              : {}),
          },
        },
        { session },
      );
      await updateAsset(a, session, { updatedBy: who.id });
      await audit(
        req,
        k,
        session,
        "version-status",
        `${a.title}: ${req.body.status}`,
        {
          assetId: a._id,
          versionId: a.currentVersionId,
          details: { status: req.body.status },
        },
      );
      return snapshot(
        req,
        k,
        session,
        "asset-status",
        `${a.title}: ${req.body.status}`,
      );
    },
  );
}
export async function uploadIntent(req: Request) {
  const action = req.body.assetId ? "update" : "write";
  const response = await mutate(
    req,
    action,
    [
      "assetId",
      "category",
      "fileName",
      "mimeType",
      "sizeBytes",
      "expectedKitRevision",
      "expectedAssetRevision",
    ],
    async (session, w, who) => {
      const k = await currentKit(req, session);
      let a: any = null;
      if (req.body.assetId) {
        a = await auth.asset(req, k, req.body.assetId, session, true);
        expected(req.body.expectedAssetRevision, a.revision);
      }
      const category = a?.category || text(req.body.category, 40, true);
      if (!rules.categories.includes(category))
        fail(400, "VALIDATION_ERROR", "Invalid category.");
      const f = rules.filePolicy(
        req.body.fileName,
        req.body.mimeType,
        req.body.sizeBytes,
        category,
      );
      const key = s3.buildObjectKey({
        workspaceId: sid(w),
        module: "brandAsset",
        entityId: sid(k._id),
        fileName: f.name,
      });
      const files = await FileAsset.create(
        [
          {
            workspaceId: w,
            module: "brandAsset",
            entityId: k._id,
            bucket: s3.getBucketName(),
            key,
            originalName: f.name,
            mimeType: f.mime,
            sizeBytes: f.size,
            uploadedBy: who.id,
            uploadedByModel: who.model,
            status: "pending",
          },
        ],
        { session },
      );
      const uploads = await BrandAssetUpload.create(
        [
          {
            workspaceId: w,
            kitId: k._id,
            assetId: a?._id,
            purpose: a ? "replacement" : "new",
            fileId: files[0]._id,
            temporaryKey: key,
            requestedName: f.name,
            requestedMimeType: f.mime,
            requestedSizeBytes: f.size,
            expectedKitRevision: k.revision,
            expectedAssetRevision: a?.revision,
            createdBy: who.id,
            createdByModel: who.model,
            expiresAt: new Date(Date.now() + 86400000),
          },
        ],
        { session },
      );
      return safeUpload(uploads[0]);
    },
  );
  const k = await auth.kit(req, req.params.kitId, undefined, true),
    u = await upload(req, k, response.uploadId);
  if (u.state !== "Pending") return { ...safeUpload(u), uploadUrl: null };
  return {
    ...safeUpload(u),
    uploadUrl: await s3.getPresignedUploadUrl({
      key: u.temporaryKey,
      contentType: u.requestedMimeType,
      expiresInSeconds: 300,
    }),
  };
}
async function upload(req: Request, k: any, id: any) {
  const u: any = await BrandAssetUpload.findOne({
    _id: oid(id),
    workspaceId: k.workspaceId,
    kitId: k._id,
    createdBy: actor(req).id,
  });
  if (!u) fail(404, "NOT_FOUND", "Upload not found.");
  if (u.expiresAt <= new Date() && u.state !== "Attached")
    fail(409, "UPLOAD_EXPIRED", "This upload expired. Start a new upload.");
  await auth.access(req, u.purpose === "new" ? "write" : "update");
  return u;
}
export async function confirm(req: Request) {
  await auth.access(req);
  only(req.body, []);
  const k = await auth.kit(req, req.params.kitId, undefined, true);
  const u = await upload(req, k, req.params.uploadId);
  if (["Confirmed", "Attached"].includes(u.state)) return safeUpload(u);
  const now = new Date(),
    lease = new Date(Date.now() + 600000),
    attemptKey = `${u.temporaryKey}.sealed-${crypto.randomUUID()}`;
  const claimed = await BrandAssetUpload.findOneAndUpdate(
    {
      _id: u._id,
      expiresAt: { $gt: now },
      $or: [
        { state: "Pending" },
        { state: "Confirming", leaseUntil: { $lt: now } },
      ],
    },
    {
      $set: { state: "Confirming", leaseUntil: lease, sealedKey: attemptKey },
      $push: { attemptKeys: attemptKey },
    },
    { returnDocument: 'after' },
  );
  if (!claimed)
    fail(
      409,
      "UPLOAD_BUSY",
      "Upload verification is already running or this upload is closed.",
    );
  try {
    const stored = await s3.headObject(u.temporaryKey);
    if (
      !stored ||
      stored.sizeBytes !== u.requestedSizeBytes ||
      stored.contentType?.split(";")[0].trim() !== u.requestedMimeType ||
      !stored.etag
    )
      fail(
        400,
        "FILE_MISMATCH",
        "Storage size/type does not match this upload.",
      );
    rules.checkHeader(
      u.requestedMimeType,
      await s3.readObjectHeader(u.temporaryKey, stored!.etag),
    );
    await s3.sealBrandAssetObject(u.temporaryKey, attemptKey, stored!.etag!);
    let confirmed: any;
    await clientModuleWrite(async (session) => {
        confirmed = await BrandAssetUpload.findOneAndUpdate(
          {
            _id: u._id,
            state: "Confirming",
            sealedKey: attemptKey,
            leaseUntil: lease,
          },
          { $set: { state: "Confirmed" }, $unset: { leaseUntil: 1 } },
          { returnDocument: 'after', session },
        );
        if (!confirmed)
          fail(409, "UPLOAD_BUSY", "Upload verification lease changed.");
        await FileAsset.updateOne(
          { _id: u.fileId, workspaceId: k.workspaceId, status: "pending" },
          { $set: { key: attemptKey, status: "confirmed" } },
          { session },
        );
    });
    return safeUpload(confirmed);
  } catch (e) {
    await BrandAssetUpload.updateOne(
      { _id: u._id, state: "Confirming", sealedKey: attemptKey },
      { $set: { state: "Pending" }, $unset: { leaseUntil: 1 } },
    );
    throw e;
  }
}
export async function cancel(req: Request) {
  await auth.access(req);
  only(req.body, []);
  const k = await auth.kit(req, req.params.kitId);
  const u = await upload(req, k, req.params.uploadId);
  const changed = await BrandAssetUpload.findOneAndUpdate(
    { _id: u._id, state: { $in: ["Pending", "Confirmed", "Cancelled"] } },
    { $set: { state: "Cancelled", expiresAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!changed)
    fail(
      409,
      "UPLOAD_BUSY",
      "Attached or verifying uploads cannot be cancelled.",
    );
  return safeUpload(changed);
}
export async function attach(req: Request, replacement: boolean) {
  return mutate(
    req,
    replacement ? "update" : "write",
    [
      "uploadId",
      "changeNote",
      "expectedKitRevision",
      "expectedAssetRevision",
      ...(replacement ? [] : rules.metadataKeys),
    ],
    async (session, w, who) => {
      const k = await currentKit(req, session);
      let a: any = replacement ? await currentAsset(req, k, session) : null;
      const u: any = await BrandAssetUpload.findOne({
        _id: oid(req.body.uploadId),
        kitId: k._id,
        workspaceId: w,
        createdBy: who.id,
        state: "Confirmed",
        expiresAt: { $gt: new Date() },
      }).session(session ?? null);
      if (
        !u ||
        u.purpose !== (replacement ? "replacement" : "new") ||
        (replacement && !same(u.assetId, a._id))
      )
        fail(
          409,
          "UPLOAD_UNAVAILABLE",
          "Use a confirmed upload belonging to this asset and user.",
        );
      const data = replacement
        ? Object.fromEntries(rules.metadataKeys.map((key) => [key, a[key]]))
        : rules.metadata(req.body);
      rules.filePolicy(
        u.requestedName,
        u.requestedMimeType,
        u.requestedSizeBytes,
        data.category,
      );
      const note = text(req.body.changeNote, 500, true);
      if (!a) {
        const rows = await BrandAsset.create(
          [
            {
              workspaceId: w,
              kitId: k._id,
              clientId: k.clientId,
              ...data,
              createdBy: who.id,
              updatedBy: who.id,
              createdByModel: who.model,
              updatedByModel: who.model,
            },
          ],
          { session },
        );
        a = rows[0];
      }
      const file = await FileAsset.findOne({
        _id: u.fileId,
        workspaceId: w,
        module: "brandAsset",
        status: "confirmed",
        key: u.sealedKey,
      }).session(session ?? null);
      if (!file)
        fail(409, "FILE_UNAVAILABLE", "Confirmed file is unavailable.");
      const v = await BrandAssetVersion.create(
        [
          {
            workspaceId: w,
            kitId: k._id,
            assetId: a._id,
            versionNumber: a.nextVersionNumber,
            fileId: file!._id,
            originalName: u.requestedName,
            mimeType: u.requestedMimeType,
            sizeBytes: u.requestedSizeBytes,
            changeNote: note,
            createdBy: who.id,
            createdByModel: who.model,
          },
        ],
        { session },
      );
      await updateAsset(a, session, {
        currentVersionId: v[0]._id,
        nextVersionNumber: a.nextVersionNumber + 1,
        updatedBy: who.id,
      });
      const attached = await BrandAssetUpload.updateOne(
        { _id: u._id, state: "Confirmed" },
        { $set: { state: "Attached", attachedVersionId: v[0]._id } },
        { session },
      );
      if (attached.modifiedCount !== 1)
        fail(409, "UPLOAD_BUSY", "This upload is no longer available.");
      const result = await snapshot(
        req,
        k,
        session,
        replacement ? "file-replaced" : "asset-created",
        `${replacement ? "Replaced" : "Added"} ${a.title}: ${note}`,
      );
      return { ...result, assetId: a._id, versionId: v[0]._id };
    },
  );
}
export async function download(req: Request) {
  await auth.access(req);
  const k = await auth.kit(req, req.params.kitId);
  const a = await auth.asset(req, k, req.params.assetId);
  const v: any = await BrandAssetVersion.findOne({
    _id: oid(req.params.versionId),
    assetId: a._id,
    kitId: k._id,
    workspaceId: k.workspaceId,
  });
  if (!v) fail(404, "NOT_FOUND", "Version not found.");
  const f = await FileAsset.findOne({
    _id: v.fileId,
    workspaceId: k.workspaceId,
    module: "brandAsset",
    status: "confirmed",
  });
  if (!f) fail(404, "NOT_FOUND", "File is unavailable.");
  const preview = req.query.preview === "true";
  if (
    preview &&
    !["image/png", "image/jpeg", "image/webp", "application/pdf"].includes(
      v.mimeType,
    )
  )
    fail(400, "PREVIEW_UNSUPPORTED", "This format is download-only.");
  return {
    url: await s3.getBrandAssetReadUrl(
      f!.key,
      v.originalName,
      v.mimeType,
      preview,
    ),
    expiresIn: 300,
  };
}
export async function restoreRevision(req: Request) {
  return mutate(
    req,
    "update",
    ["expectedKitRevision", "changeNote"],
    async (session, w, who) => {
      const k = await currentKit(req, session);
      const target: any = await BrandKitRevision.findOne({
        _id: oid(req.params.revisionId),
        kitId: k._id,
        workspaceId: w,
      })
        .session(session ?? null)
        .lean();
      if (!target) fail(404, "NOT_FOUND", "Revision not found.");
      const note = text(req.body.changeNote, 500, true);
      const assets: any[] = await BrandAsset.find({
        kitId: k._id,
        workspaceId: w,
      }).session(session ?? null);
      const entries = new Map<string, any>(
        target.assetEntries.map((x: any) => [sid(x._id), x]),
      );
      const archiveChanges =
        Boolean(k.archivedAt) !== Boolean(target.profileSnapshot.archivedAt) ||
        assets.some(
          (a) =>
            Boolean(a.archivedAt) !==
            Boolean(
              entries.get(sid(a._id))?.archivedAt ||
              (!entries.has(sid(a._id)) ? true : null),
            ),
        );
      if (
        archiveChanges &&
        !(await hasModulePermission(req, "brandAssets", "delete"))
      )
        fail(
          403,
          "FORBIDDEN",
          "Restoring archive states also requires Delete permission.",
        );
      for (const e of target.assetEntries) {
        const a = assets.find((a) => same(a._id, e._id));
        if (!a)
          fail(409, "RESTORE_INCOMPLETE", "A historical asset is unavailable.");
        const v = await BrandAssetVersion.findOne({
          _id: e.currentVersionId,
          assetId: a._id,
          kitId: k._id,
          workspaceId: w,
        }).session(session ?? null);
        const f =
          v &&
          (await FileAsset.findOne({
            _id: v.fileId,
            workspaceId: w,
            status: "confirmed",
            module: "brandAsset",
          }).session(session ?? null));
        if (!f || !(await s3.headObject(f.key)))
          fail(
            409,
            "RESTORE_INCOMPLETE",
            "A historical file is missing. Restore was not applied.",
          );
      }
      for (const a of assets) {
        const e = entries.get(sid(a._id));
        await updateAsset(
          a,
          session,
          e
            ? {
                ...Object.fromEntries(
                  rules.metadataKeys.map((key) => [key, e[key]]),
                ),
                currentVersionId: e.currentVersionId,
                archivedAt: e.archivedAt,
                updatedBy: who.id,
              }
            : { archivedAt: new Date(), updatedBy: who.id },
        );
      }
      Object.assign(k, target.profileSnapshot);
      return snapshot(
        req,
        k,
        session,
        "history-restored",
        `Restored revision ${target.revisionNumber}: ${note}`,
        target._id,
      );
    },
  );
}

export async function renewUpload(req: Request) {
  await auth.access(req);
  only(req.body, []);
  const k = await auth.kit(req, req.params.kitId, undefined, true);
  const u = await upload(req, k, req.params.uploadId);
  if (u.state !== "Pending") return { ...safeUpload(u), uploadUrl: null };
  return {
    ...safeUpload(u),
    uploadUrl: await s3.getPresignedUploadUrl({
      key: u.temporaryKey,
      contentType: u.requestedMimeType,
      expiresInSeconds: 300,
    }),
  };
}
