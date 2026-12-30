import { documentEmailSettings, sendDocumentEmail } from "./clientDocumentEmail";
export const sendEmail = sendDocumentEmail;
import { clientModuleWrite } from "./clientModuleWrite";
import mongoose from "mongoose";
import crypto from "crypto";
import { Request } from "express";
import Client from "../models/Client";
import User from "../models/User";
import TeamMember from "../models/TeamMember";
import Quotation from "../models/Quotation";
import FileAsset from "../models/FileAsset";
import {
  ClientDocument as D,
  ClientDocumentVersion as V,
  ClientDocumentEvent as E,
  ClientDocumentFileLink as L,
  ClientContractReminder as R,
  ClientDocumentOperation as Op,
  ClientDocumentCounter as Counter,
} from "../models/ClientDocument";
import {
  oid,
  workspace,
  assertAccess,
  quotationAccess,
  entitlement,
  getDocument,
} from "./clientDocumentAccess";
import {
  categories,
  fail,
  text,
  dates,
  editable,
  visibleStatus,
  pastTimestamp,
  reminderDates,
  pageQuery,
  validateFile,
  checkMagic,
} from "./clientDocumentRules";
import {
  buildObjectKey,
  getBucketName,
  getPresignedUploadUrl,
  getPresignedDownloadUrl,
  headObject,
  readObjectHeader,
  sealContractObject,
} from "./s3Service";
import { grants } from '../utils/permissionKey';

export const actor = (req: Request) => ({
  id: oid((req as any).userId),
  model: ((req as any).accountType === "member" ? "TeamMember" : "User") as
    "TeamMember" | "User",
});
export async function event(
  req: Request,
  d: any,
  v: any,
  action: string,
  detail: any,
  session: any,
) {
  const a = actor(req);
  const person: any =
    a.model === "User"
      ? await User.findById(a.id).select("name").session(session ?? null).lean()
      : await TeamMember.findById(a.id).select("name").session(session ?? null).lean();
  await E.create(
    [
      {
        workspaceId: d.workspaceId,
        documentId: d._id,
        versionId: v?._id,
        action,
        actorId: a.id,
        actorModel: a.model,
        actorName: person?.name || a.model,
        detail,
        requestId: (req as any).documentRequestId,
      },
    ],
    { session },
  );
}
export async function atomic(
  req: Request,
  operation: string,
  fn: (s: any) => Promise<any>,
) {
  const w = workspace(req),
    a = actor(req);
  const key = text(
    req.headers["idempotency-key"],
    "Idempotency-Key",
    160,
    true,
  );
  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify(req.body || {}))
    .digest("hex");
  const scope = { workspaceId: w, actorId: a.id, operation, key };
  const replay: any = await Op.findOne(scope).lean();
  if (replay) {
    if (replay.fingerprint !== fingerprint)
      fail(
        409,
        "IDEMPOTENCY_CONFLICT",
        "This operation key was used with different input.",
      );
    return replay.result;
  }
  let result: any;
  try {
    await clientModuleWrite(async (session) => {
    const prior = await Op.findOne(scope).session(session ?? null);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        fail(409, "IDEMPOTENCY_CONFLICT", "Operation key already used.");
      result = prior.result;
      return;
    }
    result = await fn(session);
    await Op.create(
      [
        {
          ...scope,
          fingerprint,
          result,
          expiresAt: new Date(Date.now() + 86400000),
        },
      ],
      { session },
    );
    });
    return result;
  } catch (e: any) {
    if (e.code === 11000) {
      const prior: any = await Op.findOne(scope).lean();
      if (prior && prior.fingerprint === fingerprint) return prior.result;
    }
    throw e;
  }
}
export function versionCheck(req: Request, d: any, v: any) {
  const b = req.body;
  if (
    !Number.isInteger(b.expectedDocumentRevision) ||
    b.expectedDocumentRevision < 1 ||
    !Number.isInteger(b.expectedVersionRevision) ||
    b.expectedVersionRevision < 1
  )
    fail(
      400,
      "VALIDATION_ERROR",
      "Document and version revisions are required.",
    );
  if (
    Number(b.expectedDocumentRevision) !== d.revision ||
    Number(b.expectedVersionRevision) !== v.revision
  )
    fail(
      409,
      "REVISION_CONFLICT",
      "This record changed. Reload and review before retrying.",
    );
  if (b.versionId && String(v._id) !== String(b.versionId))
    fail(409, "REVISION_CONFLICT", "The current version changed.");
}
export async function current(d: any, s?: any) {
  const v: any = await V.findOne({
    _id: d.currentVersionId,
    documentId: d._id,
    workspaceId: d.workspaceId,
  }).session(s || null);
  if (!v) fail(404, "NOT_FOUND", "Version not found.");
  return v;
}
export async function bump(d: any, v: any, s: any) {
  d.revision += 1;
  v.revision += 1;
  await d.save({ session: s });
  await v.save({ session: s });
}
async function relation(
  req: Request,
  id: any,
  clientId: any,
  s: any,
  self?: any,
) {
  if (!id) return undefined;
  let target = id;
  const seen = new Set<string>(self ? [String(self)] : []);
  for (let depth = 0; target; depth++) {
    if (depth > 50 || seen.has(String(target)))
      fail(400, "VALIDATION_ERROR", "Invalid or cyclic parent relationship.");
    seen.add(String(target));
    const p: any = await D.findOne({
      _id: oid(target),
      clientId,
      workspaceId: workspace(req),
      archivedAt: null,
    }).session(s ?? null);
    if (!p)
      fail(
        400,
        "VALIDATION_ERROR",
        "Parent must be an active document for the same client.",
      );
    if (p.sourceMode === "quotation" && !(await quotationAccess(req)))
      fail(403, "FORBIDDEN", "Quotation access required.");
    target = p.parentDocumentId;
  }
  return oid(id);
}
async function owner(req: Request, id: any, s: any) {
  const a = actor(req);
  if (!id) return a;
  if (String(id) === String(workspace(req)))
    return { id: workspace(req), model: "User" };
  const m: any = await TeamMember.findOne({
    _id: oid(id),
    invitedBy: workspace(req),
    status: "active",
    isDeleted: { $ne: true },
  }).session(s ?? null);
  if (!m)
    fail(400, "VALIDATION_ERROR", "Owner must be active in this workspace.");
  return { id: m._id, model: "TeamMember" };
}
async function quote(req: Request, id: any, clientId: any, s: any) {
  if (!(await quotationAccess(req)))
    fail(403, "FORBIDDEN", "Quotation proposals require Owner/Admin access.");
  await entitlement(String(workspace(req)), true);
  const q: any = await Quotation.findOne({
    _id: oid(id),
    clientId,
    workspaceId: workspace(req),
  })
    .session(s ?? null)
    .lean();
  if (!q)
    fail(
      400,
      "VALIDATION_ERROR",
      "Select an available quotation for this client.",
    );
  return {
    quotationId: q._id,
    quotationVersion: q.currentVersion,
    quotationSnapshot: {
      quotationNumber: q.quotationNumber,
      status: q.status,
      validUntil: q.validUntil,
      signature: {
        status: q.signature?.status,
        versionNumber: q.signature?.versionNumber,
        signedAt: q.signature?.signedAt,
        signerName: q.signature?.signerName,
      },
    },
  };
}
export async function safeQuote(v: any, req: Request) {
  if (!v.quotationId) return v;
  if (!(await quotationAccess(req)))
    fail(403, "FORBIDDEN", "Quotation access required.");
  const q: any = await Quotation.findOne({
    _id: v.quotationId,
    workspaceId: workspace(req),
    clientId: v.clientId,
  })
    .select(
      "status currentVersion validUntil quotationNumber signature.status signature.versionNumber signature.signedAt signature.signerName versions.versionNumber versions.status",
    )
    .lean();
  if (q) {
    v.nativeQuotation = {
      _id: q._id,
      status: q.status,
      currentVersion: q.currentVersion,
      signatureStatus: q.signature?.status,
    };
    if (q.currentVersion === v.quotationVersion)
      v.quotationSnapshot = {
        ...v.quotationSnapshot,
        status: q.status,
        validUntil: q.validUntil,
        signature: q.signature,
      };
    else {
      const pinned = q.versions?.find(
        (x: any) => x.versionNumber === v.quotationVersion,
      );
      v.quotationSnapshot = {
        ...v.quotationSnapshot,
        ...(pinned ? { status: pinned.status } : {}),
        ...(q.signature?.versionNumber === v.quotationVersion
          ? { signature: q.signature }
          : {}),
      };
    }
  }
  return v;
}
export function snapshot(d: any, c: any, v: any) {
  v.titleSnapshot = d.title;
  v.categorySnapshot = d.category;
  v.clientSnapshot = {
    companyName: c.companyName,
    legalName: c.legalName,
    contactName: c.contactName,
    contactEmail: c.contactEmail,
  };
  v.lockedAt = new Date();
}
export async function attached(d: any, v: any, fileId: any, role: string, s: any) {
  const link: any = await L.findOne({
    workspaceId: d.workspaceId,
    documentId: d._id,
    versionId: v._id,
    fileId: oid(fileId),
    role,
    unlinkedAt: null,
  }).session(s ?? null);
  const file: any = await FileAsset.findOne({
    _id: oid(fileId),
    workspaceId: d.workspaceId,
    module: "contractDocument",
    status: "confirmed",
  }).session(s ?? null);
  if (!link || !file)
    fail(
      400,
      "VALIDATION_ERROR",
      "Use a confirmed upload for this document, version and file role.",
    );
  link.claimedAt = new Date();
  await link.save({ session: s });
  return file;
}
export async function createDocument(req: Request) {
  await assertAccess(req, "write");
  return atomic(req, "create", async (s) => {
    const b = req.body,
      w = workspace(req),
      a = actor(req);
    const c: any = await Client.findOne({
      _id: oid(b.clientId),
      workspaceId: w,
      isDeleted: { $ne: true },
    }).session(s ?? null);
    if (!c) fail(400, "VALIDATION_ERROR", "Select an available client.");
    if (!categories.includes(b.category))
      fail(400, "VALIDATION_ERROR", "Invalid document category.");
    if (
      !["upload", "quotation"].includes(b.sourceMode || "upload") ||
      (b.sourceMode === "quotation" && b.category !== "Proposal")
    )
      fail(400, "VALIDATION_ERROR", "Only proposals can reference quotations.");
    const o = await owner(req, b.ownerId, s),
      year = new Date().getFullYear();
    const seq: any = await Counter.findOneAndUpdate(
      { workspaceId: w, year },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after", session: s },
    );
    const id = new mongoose.Types.ObjectId(),
      vid = new mongoose.Types.ObjectId();
    const [d] = await D.create(
      [
        {
          _id: id,
          workspaceId: w,
          clientId: c._id,
          documentNumber: `CP-${year}-${String(seq.seq).padStart(6, "0")}`,
          title: text(b.title, "title", 200, true),
          description: text(b.description, "description", 5000),
          category: b.category,
          sourceMode: b.sourceMode || "upload",
          ownerId: o.id,
          ownerModel: o.model,
          currentVersionId: vid,
          currentVersionNumber: 1,
          createdBy: a.id,
          createdByModel: a.model,
          parentDocumentId: await relation(req, b.parentDocumentId, c._id, s),
        },
      ],
      { session: s },
    );
    const [v] = await V.create(
      [
        {
          _id: vid,
          workspaceId: w,
          clientId: c._id,
          documentId: id,
          versionNumber: 1,
          ...dates(b.startDate, b.endDate, b.timezone),
          ...(b.sourceMode === "quotation"
            ? await quote(req, b.quotationId, c._id, s)
            : {}),
          createdBy: a.id,
          createdByModel: a.model,
        },
      ],
      { session: s },
    );
    await event(req, d, v, "created", { title: d.title }, s);
    return { id: String(id) };
  });
}
export async function detail(req: Request, id: any) {
  await assertAccess(req);
  const { d, client } = await getDocument(req, id, undefined, true),
    v = await safeQuote((await current(d)).toObject(), req);
  const status = visibleStatus(v);
  const permissions: any = {};
  for (const action of ["write", "update", "delete"])
    permissions[action] = await (
      await import("../middleware/auth")
    ).hasModulePermission(req, "contractsProposals", action as any);
  const actions: string[] = [];
  if (d.archivedAt) {
    if (permissions.delete) actions.push("restore");
  } else {
    if (permissions.update) {
      if (
        !v.lockedAt &&
        v.executionStatus === "Draft" &&
        (d.sourceMode === "upload" || status === "Draft")
      )
        actions.push("edit", ...(d.sourceMode === "upload" ? ["upload"] : []));
      if (
        d.sourceMode === "quotation" &&
        v.nativeQuotation?.currentVersion > v.quotationVersion
      )
        actions.push("revise");
      if (d.sourceMode === "upload") {
        if (v.executionStatus === "Draft" && !v.lockedAt) actions.push("send");
        if (v.executionStatus !== "Signed" && status !== "Expired")
          actions.push("recordSignature");
        if (v.executionStatus !== "Draft") actions.push("revise");
        actions.push("reminders");
      }
    }
    if (permissions.write)
      actions.push(
        "duplicate",
        ...(d.sourceMode === "upload" ? ["renew"] : []),
      );
    if (permissions.delete) actions.push("archive");
  }
  const emailSettings = await documentEmailSettings(d.workspaceId);
  const files = await FileAsset.find({
    _id: {
      $in: [
        v.originalFileId,
        v.signedFileId,
        ...(v.supportingFileIds || []),
      ].filter(Boolean),
    },
    workspaceId: d.workspaceId,
    status: "confirmed",
  })
    .select("_id originalName mimeType sizeBytes")
    .lean();
  const signingInfo = await (await import("./clientDocumentSigning")).signingState(d, v, files as any[], !!permissions.update && !d.archivedAt);
  if (signingInfo.canSign) actions.push("sign");
  return {
    document: {
      ...d.toObject(),
      signing: signingInfo,
      client: {
        _id: client._id,
        companyName: client.companyName,
        contactEmail: client.contactEmail,
      },
      currentVersion: {
        ...v,
        status,
        signed:
          !!v.signedFileId ||
          (v.quotationSnapshot?.signature?.status === "Signed" &&
            v.quotationSnapshot?.signature?.versionNumber ===
              v.quotationVersion),
      },
      files,
      availableActions: actions,
      emailSettings,
      emailEnabled: emailSettings.enabled,
    },
  };
}
export async function list(req: Request, summary = false) {
  const w = await assertAccess(req);
  const q: any = req.query;
  const { page, pageSize } = pageQuery(q);
  const match: any = {
    workspaceId: w,
    archivedAt: q.archived === "true" ? { $ne: null } : null,
  };
  if (q.clientId) match.clientId = oid(q.clientId);
  if (q.ownerId) match.ownerId = oid(q.ownerId);
  if (q.category) {
    if (!categories.includes(q.category))
      fail(400, "VALIDATION_ERROR", "Invalid category.");
    match.category = q.category;
  }
  if (!(await quotationAccess(req))) match.sourceMode = { $ne: "quotation" };
  const pipeline: any[] = [
    { $match: match },
    {
      $lookup: {
        from: Client.collection.name,
        localField: "clientId",
        foreignField: "_id",
        as: "client",
      },
    },
    { $unwind: "$client" },
    { $match: { "client.isDeleted": { $ne: true }, "client.workspaceId": w } },
    {
      $lookup: {
        from: V.collection.name,
        localField: "currentVersionId",
        foreignField: "_id",
        as: "version",
      },
    },
    { $unwind: "$version" },
  ];
  // Normalized status is computed BEFORE filtering/counting/paging.
  pipeline.push(
    {
      $lookup: {
        from: Quotation.collection.name,
        localField: "version.quotationId",
        foreignField: "_id",
        as: "quote",
      },
    },
    { $set: { quote: { $arrayElemAt: ["$quote", 0] } } },
  );
  pipeline.push({
    $set: {
      qs: {
        $cond: [
          { $eq: ["$quote.currentVersion", "$version.quotationVersion"] },
          "$quote",
          {
            $mergeObjects: [
              "$version.quotationSnapshot",
              {
                $arrayElemAt: [
                  {
                    $filter: {
                      input: { $ifNull: ["$quote.versions", []] },
                      as: "pinned",
                      cond: {
                        $eq: [
                          "$$pinned.versionNumber",
                          "$version.quotationVersion",
                        ],
                      },
                    },
                  },
                  0,
                ],
              },
              {
                $cond: [
                  {
                    $eq: [
                      "$quote.signature.versionNumber",
                      "$version.quotationVersion",
                    ],
                  },
                  { signature: "$quote.signature" },
                  {},
                ],
              },
            ],
          },
        ],
      },
    },
  });
  const now = new Date();
  const qExpired = {
    $or: [
      { $eq: ["$qs.status", "Expired"] },
      {
        $and: [
          {
            $not: [{ $in: ["$qs.status", ["Draft", "Cancelled", "Rejected"]] }],
          },
          { $ne: [{ $ifNull: ["$qs.validUntil", null] }, null] },
          { $lt: ["$qs.validUntil", now] },
        ],
      },
    ],
  };
  const qSigned = {
    $and: [
      { $eq: ["$qs.signature.status", "Signed"] },
      { $eq: ["$qs.signature.versionNumber", "$version.quotationVersion"] },
    ],
  };
  const uploadedExpired = {
    $and: [
      { $ne: ["$version.executionStatus", "Draft"] },
      { $ne: [{ $ifNull: ["$version.expiresAt", null] }, null] },
      { $lte: ["$version.expiresAt", now] },
    ],
  };
  pipeline.push({
    $set: {
      status: {
        $cond: [
          { $eq: ["$sourceMode", "quotation"] },
          {
            $switch: {
              branches: [
                { case: qExpired, then: "Expired" },
                { case: qSigned, then: "Signed" },
                {
                  case: { $in: ["$qs.status", ["Sent", "Viewed", "Accepted"]] },
                  then: "Sent",
                },
              ],
              default: "$qs.status",
            },
          },
          { $cond: [uploadedExpired, "Expired", "$version.executionStatus"] },
        ],
      },
    },
  });
  const extra: any = {};
  if (q.q) {
    const t = text(q.q, "q", 200).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    extra.$or = ["title", "documentNumber", "client.companyName"].map((k) => ({
      [k]: { $regex: t, $options: "i" },
    }));
  }
  if (q.endFrom || q.endTo) {
    extra["version.endDate"] = {};
    if (q.endFrom)
      extra["version.endDate"].$gte = dates("", q.endFrom, "UTC").endDate;
    if (q.endTo)
      extra["version.endDate"].$lte = dates("", q.endTo, "UTC").endDate;
  }
  if (q.renewalDue === "true") {
    extra["version.expiresAt"] = {
      $gt: new Date(),
      $lte: new Date(Date.now() + 30 * 86400000),
    };
    extra["version.executionStatus"] = { $ne: "Draft" };
    extra.sourceMode = "upload";
  }
  pipeline.push({ $match: extra });
  if (summary) {
    const renewalPipeline = [
      ...pipeline,
      {
        $match: {
          sourceMode: "upload",
          "version.executionStatus": { $ne: "Draft" },
          "version.expiresAt": {
            $gt: new Date(),
            $lte: new Date(Date.now() + 30 * 86400000),
          },
        },
      },
      { $count: "total" },
    ];
    const renewal = await D.aggregate(renewalPipeline);
    pipeline.push({ $group: { _id: "$status", count: { $sum: 1 } } });
    const rows = await D.aggregate(pipeline);
    const counts: any = {
      All: 0,
      Draft: 0,
      Sent: 0,
      Signed: 0,
      Expired: 0,
      Renewing: renewal[0]?.total || 0,
    };
    rows.forEach((r) => {
      counts[r._id] = r.count;
      counts.All += r.count;
    });
    return { summary: counts };
  }
  if (q.status) {
    if (
      !["Draft", "Sent", "Signed", "Expired", "Rejected", "Cancelled"].includes(
        q.status,
      )
    )
      fail(400, "VALIDATION_ERROR", "Invalid status.");
    pipeline.push({ $match: { status: q.status } });
  }
  const sort: any = { updatedAt: -1, _id: -1 };
  if (q.sort === "title") {
    delete sort.updatedAt;
    sort.title = 1;
  }
  if (q.sort === "endDate") {
    delete sort.updatedAt;
    sort["version.endDate"] = 1;
  }
  pipeline.push({
    $facet: {
      meta: [{ $count: "total" }],
      rows: [
        { $sort: sort },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
        {
          $project: {
            documentNumber: 1,
            title: 1,
            category: 1,
            sourceMode: 1,
            archivedAt: 1,
            ownerId: 1,
            updatedAt: 1,
            status: 1,
            "client._id": 1,
            "client.companyName": 1,
            "version.startDate": 1,
            "version.endDate": 1,
            "version.versionNumber": 1,
            "version.signedFileId": 1,
            "qs.status": 1,
          },
        },
      ],
    },
  });
  const [result] = await D.aggregate(pipeline);
  const total = result.meta[0]?.total || 0;
  return {
    documents: result.rows,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  };
}
export async function mutate(req: Request, action: string) {
  const permission = ["duplicate", "renew"].includes(action)
    ? "write"
    : ["archive", "restore"].includes(action)
      ? "delete"
      : "update";
  await assertAccess(req, permission);
  return atomic(req, `${req.params.id}:${action}`, async (s) => {
    const { d, client } = await getDocument(
      req,
      req.params.id,
      s,
      action === "restore",
    );
    let v = await current(d, s);
    const b = req.body,
      a = actor(req);
    versionCheck(req, d, v);
    if (["SENDING", "UNCERTAIN"].includes(v.emailDispatch?.state)) fail(409, "DELIVERY_UNCERTAIN", "Email sending is in progress or uncertain. Resolve its delivery status before changing this version.");
    const before = {
      title: d.title,
      ownerId: String(d.ownerId),
      versionNumber: v.versionNumber,
      startDate: v.startDate,
      endDate: v.endDate,
      originalFileId: v.originalFileId ? String(v.originalFileId) : null,
    };
    if (action === "update") {
      if (
        d.sourceMode === "quotation" &&
        visibleStatus(await safeQuote(v.toObject(), req)) !== "Draft"
      )
        fail(
          409,
          "VERSION_LOCKED",
          "The linked quotation is finalized. Create a revision referencing a newer quotation version.",
        );
      editable(v);
      if (b.clientId && String(b.clientId) !== String(d.clientId))
        fail(
          400,
          "VALIDATION_ERROR",
          "Create a separate record to change the client.",
        );
      if (b.title !== undefined) d.title = text(b.title, "title", 200, true);
      if (b.description !== undefined)
        d.description = text(b.description, "description", 5000);
      if (b.ownerId !== undefined) {
        const o = await owner(req, b.ownerId, s);
        d.ownerId = o.id;
        d.ownerModel = o.model;
      }
      if (b.parentDocumentId !== undefined)
        d.parentDocumentId =
          (await relation(req, b.parentDocumentId, d.clientId, s, d._id)) ||
          null;
      Object.assign(
        v,
        dates(
          b.startDate === undefined ? v.startDate : b.startDate,
          b.endDate === undefined ? v.endDate : b.endDate,
          b.timezone === undefined ? v.timezone : b.timezone,
        ),
      );
      if (d.sourceMode === "quotation" && b.quotationId)
        Object.assign(v, await quote(req, b.quotationId, d.clientId, s));
    } else if (action === "record-sent") {
      if (d.sourceMode !== "upload")
        fail(
          409,
          "QUOTATION_WORKFLOW",
          "Send this proposal using the existing quotation workflow.",
        );
      editable(v);
      if (!v.originalFileId)
        fail(400, "VALIDATION_ERROR", "Attach an original document first.");
      await attached(d, v, v.originalFileId, "original", s);
      v.sentAt = pastTimestamp(b.sentAt, "sentAt");
      v.recordedSentAt = new Date();
      v.sentBy = a.id;
      const recipient = text(b.recipient, "recipient", 320, true);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))
        fail(400, "VALIDATION_ERROR", "Enter a valid recipient email.");
      v.recipientSnapshot = {
        email: recipient,
        method: text(b.method || "Email", "method", 100),
        note: text(b.note, "note", 2000),
      };
      v.executionStatus = "Sent";
      snapshot(d, client, v);
    } else if (action === "record-signature") {
      if (d.sourceMode !== "upload")
        fail(409, "QUOTATION_WORKFLOW", "Use the quotation signing workflow.");
      if (v.executionStatus === "Signed" || visibleStatus(v) === "Expired")
        fail(
          409,
          "VERSION_LOCKED",
          "Create a revision before recording new signing evidence.",
        );
      if (!v.originalFileId)
        fail(400, "VALIDATION_ERROR", "Attach the original first.");
      await attached(d, v, b.signedFileId, "signedEvidence", s);
      v.signedFileId = oid(b.signedFileId);
      v.signedByName = text(b.signedByName, "signedByName", 200, true);
      v.signedByEmail = text(b.signedByEmail, "signedByEmail", 320);
      if (
        v.signedByEmail &&
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.signedByEmail)
      )
        fail(400, "VALIDATION_ERROR", "Invalid signer email.");
      v.signedAt = pastTimestamp(b.signedAt, "signedAt");
      v.recordedSignedAt = new Date();
      v.recordedBy = a.id;
      v.executionStatus = "Signed";
      snapshot(d, client, v);
      d.latestSignedVersionId = v._id;
    } else if (action === "versions") {
      if (
        v.executionStatus === "Draft" &&
        !v.lockedAt &&
        d.sourceMode === "upload"
      )
        fail(409, "REVISION_CONFLICT", "A Draft already exists.");
      const reason = text(b.reason, "reason", 2000, true);
      const previous = v;
      const values: any = {
        workspaceId: d.workspaceId,
        clientId: d.clientId,
        documentId: d._id,
        versionNumber: d.currentVersionNumber + 1,
        ...dates(v.startDate, v.endDate, v.timezone),
        originalFileId: v.originalFileId,
        supportingFileIds: v.supportingFileIds,
        changeReason: reason,
        createdBy: a.id,
        createdByModel: a.model,
      };
      if (d.sourceMode === "quotation") {
        const next = await quote(
          req,
          b.quotationId || v.quotationId,
          d.clientId,
          s,
        );
        if (
          String(next.quotationId) === String(v.quotationId) &&
          next.quotationVersion <= v.quotationVersion
        )
          fail(
            409,
            "VERSION_LOCKED",
            "There is no newer quotation version to link.",
          );
        Object.assign(values, next);
      }
      [v] = await V.create([values], { session: s });
      const links: any[] = await L.find({
        versionId: previous._id,
        claimedAt: { $ne: null },
        role: { $in: ["original", "supporting"] },
        unlinkedAt: null,
      })
        .session(s ?? null)
        .lean();
      if (links.length)
        await L.insertMany(
          links.map((l) => ({
            workspaceId: d.workspaceId,
            documentId: d._id,
            versionId: v._id,
            fileId: l.fileId,
            role: l.role,
            claimedAt: new Date(),
          })),
          { session: s },
        );
      d.currentVersionId = v._id;
      d.currentVersionNumber = v.versionNumber;
    } else if (action === "archive" || action === "restore") {
      if (action === "archive") {
        d.archivedAt = new Date();
        d.archivedBy = a.id;
        d.archiveReason = text(b.reason, "reason", 2000, true);
      } else {
        d.archivedAt = null;
      }
      d.scheduleRevision += 1;
      d.reminderSettings = { ...(d.reminderSettings || {}), enabled: false };
      await R.updateMany(
        {
          documentId: d._id,
          status: { $in: ["pending", "processing", "failed"] },
        },
        { $set: { status: "cancelled" } },
        { session: s },
      );
    } else if (action === "duplicate" || action === "renew") {
      if (action === "renew" && d.sourceMode !== "upload")
        fail(
          400,
          "VALIDATION_ERROR",
          "Renew agreements using uploaded documents.",
        );
      const year = new Date().getFullYear(),
        seq: any = await Counter.findOneAndUpdate(
          { workspaceId: d.workspaceId, year },
          { $inc: { seq: 1 } },
          { upsert: true, returnDocument: "after", session: s },
        );
      const id = new mongoose.Types.ObjectId(),
        vid = new mongoose.Types.ObjectId();
      const [copy] = await D.create(
        [
          {
            workspaceId: d.workspaceId,
            clientId: d.clientId,
            _id: id,
            currentVersionId: vid,
            currentVersionNumber: 1,
            documentNumber: `CP-${year}-${String(seq.seq).padStart(6, "0")}`,
            title:
              `${d.title} (${action === "renew" ? "renewal" : "copy"})`.slice(
                0,
                200,
              ),
            description: d.description,
            category: d.category,
            sourceMode: d.sourceMode,
            ownerId: a.id,
            ownerModel: a.model,
            createdBy: a.id,
            createdByModel: a.model,
            renewedFromDocumentId: action === "renew" ? d._id : null,
          },
        ],
        { session: s },
      );
      const [newV] = await V.create(
        [
          {
            _id: vid,
            workspaceId: d.workspaceId,
            clientId: d.clientId,
            documentId: id,
            versionNumber: 1,
            timezone: v.timezone,
            createdBy: a.id,
            createdByModel: a.model,
            ...(action === "duplicate" && d.sourceMode === "quotation"
              ? await quote(req, v.quotationId, d.clientId, s)
              : {}),
          },
        ],
        { session: s },
      );
      await event(req, copy, newV, action, { sourceDocumentId: d._id }, s);
      return { id: String(id) };
    } else if (action === "attach") {
      editable(v);
      const role = b.role;
      if (!["original", "supporting"].includes(role))
        fail(400, "VALIDATION_ERROR", "Invalid attachment role.");
      await attached(d, v, req.params.fileId, role, s);
      if (role === "original") v.originalFileId = oid(req.params.fileId);
      else {
        const ids = (v.supportingFileIds || []).map(String);
        if (!ids.includes(String(req.params.fileId))) {
          if (ids.length >= 10)
            fail(400, "VALIDATION_ERROR", "Maximum 10 supporting files.");
          v.supportingFileIds.push(oid(req.params.fileId));
        }
      }
    } else if (action === "unlink") {
      editable(v);
      const id = String(req.params.fileId);
      if (String(v.originalFileId) === id) v.originalFileId = null;
      v.supportingFileIds = (v.supportingFileIds || []).filter(
        (x: any) => String(x) !== id,
      );
      await L.updateMany(
        {
          versionId: v._id,
          fileId: oid(id),
          role: { $in: ["original", "supporting"] },
        },
        { $set: { unlinkedAt: new Date() } },
        { session: s },
      );
    } else if (action === "reminder-retry") {
      const item: any = await R.findOne({
        _id: oid(req.params.reminderId),
        documentId: d._id,
        workspaceId: d.workspaceId,
        status: "failed",
      }).session(s ?? null);
      if (
        !item ||
        !d.reminderSettings?.enabled ||
        item.scheduleRevision !== d.scheduleRevision ||
        String(item.versionId) !== String(d.activeReminderVersionId)
      )
        fail(
          409,
          "REMINDER_UNAVAILABLE",
          "Only failed reminders on the active schedule can be retried.",
        );
      const target: any = await V.findById(item.versionId).session(s ?? null);
      if (
        !target?.expiresAt ||
        new Date(target.expiresAt) <= new Date() ||
        Date.now() - +new Date(item.dueAt) > 86400000
      )
        fail(
          409,
          "REMINDER_UNAVAILABLE",
          "The reminder is outside its delivery window.",
        );
      await validateRecipient(
        String(d.workspaceId),
        String(item.recipientId),
        s,
      );
      item.status = "pending";
      item.nextAttemptAt = new Date();
      item.attempts = 0;
      item.leaseUntil = null;
      await item.save({ session: s });
    } else if (action === "reminders") {
      if (d.sourceMode !== "upload")
        fail(
          400,
          "VALIDATION_ERROR",
          "Quotation expiry uses the quotation workflow.",
        );
      if (b.enabled !== true) {
        d.reminderSettings = { ...(d.reminderSettings || {}), enabled: false };
      } else {
        const target: any = await V.findOne({
          _id: oid(b.reminderVersionId || b.versionId),
          documentId: d._id,
          workspaceId: d.workspaceId,
        }).session(s ?? null);
        if (
          !target ||
          target.executionStatus === "Draft" ||
          visibleStatus(target) === "Expired" ||
          !target.endDate
        )
          fail(
            400,
            "VALIDATION_ERROR",
            "Choose a finalized, unexpired version with an end date.",
          );
        if (
          !Array.isArray(b.channels) ||
          b.channels.length !== 1 ||
          b.channels[0] !== "inApp"
        )
          fail(
            400,
            "VALIDATION_ERROR",
            "This release supports in-app reminders. Email is not enabled.",
          );
        if (
          !Array.isArray(b.recipientIds) ||
          !b.recipientIds.length ||
          b.recipientIds.length > 20
        )
          fail(400, "VALIDATION_ERROR", "Select 1–20 recipients.");
        const recipients = [...new Set<string>(b.recipientIds.map(String))];
        for (const id of recipients)
          await validateRecipient(String(d.workspaceId), id, s);
        const times = reminderDates(
          target.endDate,
          text(b.timezone || target.timezone, "timezone", 100, true),
          text(b.localTime || "09:00", "localTime", 5, true),
          b.leadDays,
        );
        d.scheduleRevision += 1;
        d.activeReminderVersionId = target._id;
        d.reminderSettings = {
          enabled: true,
          versionId: String(target._id),
          leadDays: b.leadDays,
          localTime: b.localTime || "09:00",
          timezone: b.timezone || target.timezone,
          recipientIds: recipients,
          channels: ["inApp"],
        };
        await R.updateMany(
          {
            documentId: d._id,
            status: { $in: ["pending", "processing", "failed"] },
          },
          { $set: { status: "cancelled" } },
          { session: s },
        );
        await R.insertMany(
          times.flatMap((t) =>
            recipients.map((recipientId) => ({
              workspaceId: d.workspaceId,
              documentId: d._id,
              versionId: target._id,
              scheduleRevision: d.scheduleRevision,
              recipientId,
              channel: "inApp",
              ...t,
              nextAttemptAt: t.dueAt,
            })),
          ),
          { session: s },
        );
      }
      if (b.enabled !== true) {
        d.scheduleRevision += 1;
        await R.updateMany(
          {
            documentId: d._id,
            status: { $in: ["pending", "processing", "failed"] },
          },
          { $set: { status: "cancelled" } },
          { session: s },
        );
      }
    } else fail(404, "NOT_FOUND", "Unknown document operation.");
    await bump(d, v, s);
    await event(
      req,
      d,
      v,
      action,
      {
        reason: text(b.reason || b.note, "reason", 2000),
        before,
        after: {
          title: d.title,
          ownerId: String(d.ownerId),
          versionNumber: v.versionNumber,
          startDate: v.startDate,
          endDate: v.endDate,
          originalFileId: v.originalFileId ? String(v.originalFileId) : null,
        },
      },
      s,
    );
    return { id: String(d._id) };
  });
}
export async function validateRecipient(w: string, id: string, s?: any) {
  if (id === w) {
    const u = await User.exists({ _id: oid(w) }).session(s || null);
    if (u) return;
  }
  const m: any = await TeamMember.findOne({
    _id: oid(id),
    invitedBy: oid(w),
    status: "active",
    isDeleted: { $ne: true },
  })
    .populate("role", "accessLevel")
    .session(s || null)
    .lean();
  if (
    !m ||
    (m.role?.accessLevel !== "Admin" &&
      !grants(m.permissions, "contractsProposals", "read"))
  )
    fail(
      400,
      "VALIDATION_ERROR",
      "Reminder recipients must be active and able to read contracts.",
    );
}
export async function uploadUrl(req: Request) {
  await assertAccess(req, "update");
  const result = await atomic(req, `${req.params.id}:upload-url`, async (s) => {
    const { d } = await getDocument(req, req.params.id, s),
      v = await current(d, s),
      b = req.body;
    versionCheck(req, d, v);
    if (d.sourceMode !== "upload")
      fail(400, "VALIDATION_ERROR", "Use the existing quotation workflow.");
    if (!["original", "supporting", "signedEvidence"].includes(b.role))
      fail(400, "VALIDATION_ERROR", "Invalid file role.");
    if (b.role === "signedEvidence") {
      if (v.executionStatus === "Signed" || visibleStatus(v) === "Expired")
        fail(
          409,
          "VERSION_LOCKED",
          "This version cannot receive signing evidence.",
        );
    } else editable(v);
    const fileName = text(b.fileName, "fileName", 200, true);
    validateFile(b.mimeType, b.sizeBytes, fileName);
    const key = buildObjectKey({
      workspaceId: String(d.workspaceId),
      module: "contractDocument",
      entityId: String(d._id),
      fileName,
    });
    const a = actor(req);
    const [file] = await FileAsset.create(
      [
        {
          workspaceId: d.workspaceId,
          module: "contractDocument",
          entityId: d._id,
          bucket: getBucketName(),
          key,
          originalName: fileName,
          mimeType: b.mimeType,
          sizeBytes: b.sizeBytes,
          uploadedBy: a.id,
          uploadedByModel: a.model,
          status: "pending",
        },
      ],
      { session: s },
    );
    await L.create(
      [
        {
          workspaceId: d.workspaceId,
          documentId: d._id,
          versionId: v._id,
          fileId: file._id,
          role: b.role,
          uploadKey: key,
        },
      ],
      { session: s },
    );
    return { fileId: String(file._id), key, mimeType: b.mimeType };
  });
  return {
    ...result,
    uploadUrl: await getPresignedUploadUrl({
      key: result.key,
      contentType: result.mimeType,
    }),
    expiresIn: 300,
  };
}
export async function confirmFile(req: Request) {
  await assertAccess(req, "update");
  const { d } = await getDocument(req, req.params.id);
  const file: any = await FileAsset.findOne({
    _id: oid(req.params.fileId),
    workspaceId: d.workspaceId,
    module: "contractDocument",
    status: { $ne: "deleted" },
  });
  const link: any = await L.findOne({ fileId: file?._id, documentId: d._id });
  if (!file || !link) fail(404, "NOT_FOUND", "File not found.");
  const v: any = await V.findById(link.versionId);
  if (!v || String(d.currentVersionId) !== String(v._id))
    fail(409, "VERSION_LOCKED", "Upload belongs to an older version.");
  if (link.role !== "signedEvidence") editable(v);
  else if (v.executionStatus === "Signed")
    fail(409, "VERSION_LOCKED", "Signing evidence already finalized.");
  if (file.status === "confirmed")
    return {
      file: {
        _id: file._id,
        originalName: file.originalName,
        status: file.status,
      },
    };
  const token = crypto.randomUUID();
  const claim: any = await L.findOneAndUpdate(
    {
      _id: link._id,
      $or: [
        { confirmationLease: null },
        { confirmationLease: { $lt: new Date() } },
      ],
    },
    {
      $set: {
        confirmationToken: token,
        confirmationLease: new Date(Date.now() + 120000),
      },
    },
    { returnDocument: "after" },
  );
  if (!claim)
    fail(
      409,
      "UPLOAD_CONFIRMING",
      "This upload is already being confirmed. Retry shortly.",
    );
  try {
    const head = await headObject(file.key);
    if (!head) fail(400, "VALIDATION_ERROR", "Upload has not reached storage.");
    validateFile(head!.contentType || file.mimeType, head!.sizeBytes);
    if (
      head!.sizeBytes !== file.sizeBytes ||
      head!.contentType !== file.mimeType
    )
      fail(
        400,
        "VALIDATION_ERROR",
        "Uploaded file differs from the requested metadata.",
      );
    checkMagic(file.mimeType, await readObjectHeader(file.key, head!.etag));
    const sealedKey = await sealContractObject(file.key, head!.etag);
    await clientModuleWrite(async (session) => {
        const l: any = await L.findOne({
          _id: link._id,
          confirmationToken: token,
        }).session(session ?? null);
        if (!l)
          fail(409, "UPLOAD_CONFIRMING", "Upload confirmation lease changed.");
        const f: any = await FileAsset.findOne({
          _id: file._id,
          status: "pending",
        }).session(session ?? null);
        if (!f)
          fail(409, "UPLOAD_CONFIRMING", "Upload has already been confirmed.");
        const { d: parent } = await getDocument(req, req.params.id, session);
        const version = await current(parent, session);
        if (String(version._id) !== String(l.versionId))
          fail(409, "VERSION_LOCKED", "The document version changed.");
        if (l.role === "signedEvidence") {
          if (
            version.executionStatus === "Signed" ||
            visibleStatus(version) === "Expired"
          )
            fail(
              409,
              "VERSION_LOCKED",
              "Version cannot receive signing evidence.",
            );
        } else editable(version);
        f.key = sealedKey;
        f.status = "confirmed";
        await f.save({ session });
        l.confirmationLease = null;
        await l.save({ session });
    });
    return {
      file: {
        _id: file._id,
        originalName: file.originalName,
        status: "confirmed",
      },
    };
  } finally {
    await L.updateOne(
      { _id: link._id, confirmationToken: token },
      { $set: { confirmationLease: null } },
    );
  }
}
export async function download(req: Request) {
  await assertAccess(req);
  const { d } = await getDocument(req, req.params.id, undefined, true);
  const link = await L.findOne({
    documentId: d._id,
    workspaceId: d.workspaceId,
    fileId: oid(req.params.fileId),
    claimedAt: { $ne: null },
    unlinkedAt: null,
  });
  const file: any =
    link &&
    (await FileAsset.findOne({
      _id: link.fileId,
      workspaceId: d.workspaceId,
      status: "confirmed",
    }));
  if (!file) fail(404, "NOT_FOUND", "Attached file not found.");
  const preview = req.query.preview === "true";
  if (
    preview &&
    !["application/pdf", "image/jpeg", "image/png", "image/webp"].includes(
      file.mimeType,
    )
  )
    fail(
      415,
      "UNSUPPORTED_FILE_TYPE",
      "Preview is available for PDFs and images. Download this file instead.",
    );
  return {
    url: await getPresignedDownloadUrl({
      key: file.key,
      downloadFileName: preview ? undefined : file.originalName,
      previewMimeType: preview ? file.mimeType : undefined,
    }),
    mimeType: file.mimeType,
    originalName: file.originalName,
    expiresIn: 600,
  };
}
export async function collection(req: Request, kind: string) {
  await assertAccess(req);
  const { d } = await getDocument(req, req.params.id, undefined, true);
  const { page, pageSize } = pageQuery(req.query);
  const model = kind === "versions" ? V : kind === "activity" ? E : R;
  const filter: any = { workspaceId: d.workspaceId, documentId: d._id };
  const total = await model.countDocuments(filter);
  const rows: any[] = await model
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .lean();
  if (kind === "versions")
    for (const v of rows) {
      await safeQuote(v, req);
      v.status = visibleStatus(v);
    }
  return {
    [kind]: rows,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  };
}
export async function comments(req: Request, action: string) {
  await assertAccess(req, "update");
  return atomic(
    req,
    `${req.params.id}:comment:${action}:${req.params.commentId || ""}`,
    async (s) => {
      const { d } = await getDocument(req, req.params.id, s),
        a = actor(req),
        body = text(req.body.text, "text", 5000, action !== "delete");
      if (action === "create")
        await E.create(
          [
            {
              workspaceId: d.workspaceId,
              documentId: d._id,
              versionId: d.currentVersionId,
              action: "comment",
              actorId: a.id,
              actorModel: a.model,
              text: body,
            },
          ],
          { session: s },
        );
      else {
        const c: any = await E.findOne({
          _id: oid(req.params.commentId),
          documentId: d._id,
          workspaceId: d.workspaceId,
          action: "comment",
          deletedAt: null,
        }).session(s ?? null);
        if (!c) fail(404, "NOT_FOUND", "Comment not found.");
        if (String(c.actorId) !== String(a.id))
          fail(403, "FORBIDDEN", "Only the author may change a comment.");
        c.editHistory.push({ text: c.text, at: new Date() });
        if (action === "delete") {
          c.text = "";
          c.deletedAt = new Date();
        } else {
          c.text = body;
          c.editedAt = new Date();
        }
        await c.save({ session: s });
      }
      return { id: String(d._id) };
    },
  );
}
export async function options(req: Request) {
  const w = await assertAccess(req);
  const search = text(req.query.q, "q", 100).replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&",
  );
  const clientPage = Number(req.query.clientPage || 1);
  if (!Number.isInteger(clientPage) || clientPage < 1 || clientPage > 10000) fail(400, "VALIDATION_ERROR", "Invalid client page.");
  const clients = await Client.find({
    workspaceId: w,
    isDeleted: { $ne: true },
    ...(search ? { $or: [{ companyName: { $regex: search, $options: "i" } }, { contactEmail: { $regex: search, $options: "i" } }] } : {}),
  })
    .select("_id companyName contactEmail")
    .sort({ companyName: 1, _id: 1 })
    .skip((clientPage - 1) * 30)
    .limit(31)
    .lean();
  const members: any[] = await TeamMember.find({
    invitedBy: w,
    status: "active",
    isDeleted: { $ne: true },
  })
    .select("_id name permissions role")
    .populate("role", "accessLevel")
    .lean();
  const u: any = await User.findById(w).select("_id name").lean();
  const recipients = [
    ...(u ? [{ _id: u._id, name: u.name || "Workspace owner" }] : []),
    ...members
      .filter(
        (m) =>
          m.role?.accessLevel === "Admin" ||
          grants(m.permissions, "contractsProposals", "read"),
      )
      .map((m) => ({ _id: m._id, name: m.name })),
  ];
  let quotations: any[] = [];
  const canQuote = await quotationAccess(req);
  if (canQuote && req.query.clientId) {
    await entitlement(String(w), true);
    quotations = await Quotation.find({
      workspaceId: w,
      clientId: oid(req.query.clientId),
    })
      .select("_id quotationNumber status currentVersion")
      .sort({ updatedAt: -1 })
      .limit(100)
      .lean();
  }
  return {
    clients: clients.slice(0, 30),
    clientsHasMore: clients.length > 30,
    owners: [
      ...(u ? [{ _id: u._id, name: u.name || "Workspace owner" }] : []),
      ...members.map((m) => ({ _id: m._id, name: m.name })),
    ],
    recipients,
    quotations,
    canQuote,
    emailEnabled: true,
  };
}
