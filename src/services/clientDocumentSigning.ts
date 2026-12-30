import crypto from "crypto";
import { Request } from "express";
import FileAsset from "../models/FileAsset";
import Client from "../models/Client";
import {
  ClientDocument as D,
  ClientDocumentVersion as V,
  ClientDocumentFileLink as L,
  ClientDocumentEvent as E,
  ClientDocumentOperation as Op,
} from "../models/ClientDocument";
import { ClientDocumentSignRequest as SR, ClientDocumentSignature as SIG } from "../models/ClientDocumentSignRequest";
import { assertAccess, getDocument, workspace } from "./clientDocumentAccess";
import { fail, text, visibleStatus } from "./clientDocumentRules";
import { atomic, current, versionCheck, bump, snapshot, attached, event, actor } from "./clientDocumentService";
import { clientModuleWrite } from "./clientModuleWrite";
import {
  buildObjectKey, getBucketName, getObjectBytes, getPresignedDownloadUrl,
  headObject, putObject, sealContractObject,
} from "./s3Service";
import { documentEmailSettings, documentProvider } from "./clientDocumentEmail";
import { isLiveEmailProvider } from "./emailProviderNames";
import { renderEmailLayout, paragraphHtml, linkHtml } from "./emailLayout";
import { createActivityNotification } from "./notificationService";
import { isSignatureImage, sha256, stampSignaturePage } from "./documentSigningPdf";

const emailRe = /^[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+$/;
const LINK_DAYS = 7;
const productName = () => process.env.PRODUCT_NAME || "Cubigent";
const appUrl = () => (process.env.PUBLIC_APP_URL || process.env.FRONTEND_URL || "http://localhost:5173").replace(/\/+$/, "");
const hashToken = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
const ipOf = (req: Request) => String(req.ip || req.socket?.remoteAddress || "").slice(0, 64);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function image(value: unknown): string {
  if (!isSignatureImage(value))
    fail(400, "VALIDATION_ERROR", "Add your signature (draw, type or upload one) before signing.");
  return value as string;
}
function optionalEmail(value: unknown, field = "email") {
  const s = text(value, field, 320).toLowerCase();
  if (s && !emailRe.test(s)) fail(400, "VALIDATION_ERROR", "Enter a valid email address.");
  return s;
}
/** The link token is derived from the idempotency key, so a retried request returns the same link and no token is stored in plain text. */
function linkToken(documentId: string, key: string) {
  const secret = process.env.DOCUMENT_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!secret) fail(503, "NOT_CONFIGURED", "A server secret (JWT_SECRET) is required to create signing links.");
  return crypto.createHmac("sha256", secret!).update(`sign-link:${documentId}:${key}`).digest("base64url");
}

function assertSignable(d: any, v: any) {
  if (d.archivedAt) fail(409, "ARCHIVED", "Restore this document before signing.");
  if (d.sourceMode !== "upload") fail(409, "QUOTATION_WORKFLOW", "Use the quotation signing workflow for this proposal.");
  if (v.executionStatus === "Signed" || visibleStatus(v) === "Expired")
    fail(409, "VERSION_LOCKED", "Create a revision before signing this document again.");
  if (["SENDING", "UNCERTAIN"].includes(v.emailDispatch?.state))
    fail(409, "DELIVERY_UNCERTAIN", "Email sending is in progress or uncertain. Resolve it before signing.");
}

async function originalPdf(d: any, v: any) {
  if (!v.originalFileId) fail(400, "FILE_REQUIRED", "Attach the original document first.");
  const link = await L.findOne({
    documentId: d._id, versionId: v._id, fileId: v.originalFileId, workspaceId: d.workspaceId,
    role: "original", claimedAt: { $ne: null }, unlinkedAt: null,
  });
  const file: any = link && (await FileAsset.findOne({
    _id: v.originalFileId, workspaceId: d.workspaceId, module: "contractDocument", status: "confirmed",
  }));
  if (!file) fail(400, "FILE_REQUIRED", "Attach the original document first.");
  if (file.mimeType !== "application/pdf")
    fail(400, "PDF_REQUIRED", "Only PDF documents can be signed in the CRM. Upload the signed copy instead.");
  return file;
}

/** Stores the signed PDF exactly like a normal upload: sealed object + confirmed file + signedEvidence link. */
async function storeSigned(d: any, v: any, bytes: Buffer, by: { id: any; model: string }) {
  const fileName = `${d.documentNumber}-v${v.versionNumber}-signed.pdf`;
  const key = buildObjectKey({ workspaceId: String(d.workspaceId), module: "contractDocument", entityId: String(d._id), fileName });
  await putObject({ key, body: bytes, contentType: "application/pdf" });
  const head = await headObject(key);
  if (!head) fail(503, "STORAGE_ERROR", "The signed copy could not be stored. Please try again.");
  const sealedKey = await sealContractObject(key, head!.etag);
  const [asset]: any = await FileAsset.create([{
    workspaceId: d.workspaceId, module: "contractDocument", entityId: d._id, bucket: getBucketName(),
    key: sealedKey, originalName: fileName, mimeType: "application/pdf", sizeBytes: bytes.length,
    uploadedBy: by.id, uploadedByModel: by.model, status: "confirmed",
  }] as any);
  await L.create([{ workspaceId: d.workspaceId, documentId: d._id, versionId: v._id, fileId: asset._id, role: "signedEvidence", uploadKey: key }]);
  return asset;
}
async function discardSigned(asset: any) {
  try {
    await FileAsset.updateOne({ _id: asset._id }, { $set: { status: "deleted" } });
    await L.updateOne({ fileId: asset._id }, { $set: { unlinkedAt: new Date() } });
  } catch (e: any) { console.error("[clientDocuments/signing] cleanup", e?.message); }
}
const metaOf = (d: any, v: any, client: any, originalSha256: string) => ({
  title: d.title, documentNumber: d.documentNumber, versionNumber: v.versionNumber,
  clientName: client?.companyName || "", originalSha256, productName: productName(),
});

// ───────────────────────── team member signs inside the CRM ─────────────────────────
// finalize !== false  → the document is stamped, saved as the signed copy and marked Signed.
// finalize === false  → only the company signature is saved; the client signs next via a link.
export async function signInternal(req: Request) {
  await assertAccess(req, "update");
  const b = req.body || {}, a = actor(req);
  if (b.consent !== true) fail(400, "VALIDATION_ERROR", "Confirm that you agree to sign electronically.");
  const name = text(b.signerName, "signerName", 200, true);
  const email = optionalEmail(b.signerEmail, "signerEmail");
  const img = image(b.signatureDataUrl);
  const finalize = b.finalize !== false;
  const operation = `${req.params.id}:${finalize ? "sign-internal" : "company-sign"}`;
  const key = text(req.headers["idempotency-key"], "Idempotency-Key", 160, true);
  const prior: any = await Op.findOne({ workspaceId: workspace(req), actorId: a.id, operation, key }).lean();
  if (prior) return prior.result;

  const { d, client } = await getDocument(req, req.params.id);
  const v = await current(d);
  versionCheck(req, d, v);
  assertSignable(d, v);
  const file = await originalPdf(d, v);
  const signedAt = new Date(), ip = ipOf(req);
  const record = { name, email: email || undefined, signedAt, ip, imageDataUrl: img, signerId: a.id, signerModel: a.model };

  if (!finalize) {
    return atomic(req, operation, async (s) => {
      const { d: doc } = await getDocument(req, req.params.id, s);
      const ver = await current(doc, s);
      versionCheck(req, doc, ver);
      assertSignable(doc, ver);
      await SIG.findOneAndUpdate({ versionId: ver._id }, { $set: { workspaceId: doc.workspaceId, documentId: doc._id, ...record } }, { upsert: true, session: s });
      ver.companySignedAt = signedAt;
      ver.companySignedByName = name;
      await bump(doc, ver, s);
      await event(req, doc, ver, "company-signed", { signerName: name }, s);
      return { id: String(doc._id) };
    });
  }

  const original = await getObjectBytes(file.key);
  const originalSha256 = sha256(original);
  const stamped = await stampSignaturePage(original, metaOf(d, v, client, originalSha256), [{ role: "Company", ...record, email: email || undefined }]);
  const asset = await storeSigned(d, v, stamped, a);
  try {
    return await atomic(req, operation, async (s) => {
      const { d: doc, client: cl } = await getDocument(req, req.params.id, s);
      const ver = await current(doc, s);
      versionCheck(req, doc, ver);
      assertSignable(doc, ver);
      await attached(doc, ver, asset._id, "signedEvidence", s);
      ver.signedFileId = asset._id;
      ver.signedByName = name;
      ver.signedByEmail = email || undefined;
      ver.signedAt = signedAt;
      ver.recordedSignedAt = new Date();
      ver.recordedBy = a.id;
      ver.executionStatus = "Signed";
      snapshot(doc, cl, ver);
      doc.latestSignedVersionId = ver._id;
      await SIG.findOneAndUpdate({ versionId: ver._id }, { $set: { workspaceId: doc.workspaceId, documentId: doc._id, ...record } }, { upsert: true, session: s });
      await bump(doc, ver, s);
      await event(req, doc, ver, "signed-in-app", { signerName: name, fileId: String(asset._id), originalSha256 }, s);
      return { id: String(doc._id) };
    });
  } catch (e) {
    await discardSigned(asset);
    throw e;
  }
}

// ───────────────────────── send the client a private signing link ─────────────────────────
export async function requestSignature(req: Request) {
  await assertAccess(req, "update");
  const b = req.body || {}, a = actor(req);
  const recipient = optionalEmail(b.recipient, "recipient");
  if (!recipient) fail(400, "VALIDATION_ERROR", "Enter the client's email address.");
  const recipientName = text(b.recipientName, "recipientName", 200);
  const message = text(b.message, "message", 1000);
  const operation = `${req.params.id}:request-signature`;
  const key = text(req.headers["idempotency-key"], "Idempotency-Key", 160, true);
  const replay = !!(await Op.findOne({ workspaceId: workspace(req), actorId: a.id, operation, key }).lean());

  const { d, client } = await getDocument(req, req.params.id);
  const v = await current(d);
  versionCheck(req, d, v);
  assertSignable(d, v);
  await originalPdf(d, v);
  const token = linkToken(String(d._id), key);

  await atomic(req, operation, async (s) => {
    const { d: doc, client: cl } = await getDocument(req, req.params.id, s);
    const ver = await current(doc, s);
    versionCheck(req, doc, ver);
    assertSignable(doc, ver);
    await SR.updateMany({ versionId: ver._id, status: { $in: ["pending", "processing"] } }, { $set: { status: "revoked" } }, { session: s });
    await SR.create([{
      workspaceId: doc.workspaceId, documentId: doc._id, versionId: ver._id, tokenHash: hashToken(token),
      signerName: recipientName || undefined, signerEmail: recipient, message: message || undefined,
      expiresAt: new Date(Date.now() + LINK_DAYS * 86400000), createdBy: a.id, createdByModel: a.model,
    }], { session: s });
    if (ver.executionStatus === "Draft") {
      const now = new Date();
      ver.sentAt = now; ver.recordedSentAt = now; ver.sentBy = a.id;
      ver.recipientSnapshot = { email: recipient, method: "E-signature link", note: message || undefined };
      ver.executionStatus = "Sent";
      snapshot(doc, cl, ver);
    }
    await bump(doc, ver, s);
    await event(req, doc, ver, "signature-requested", { recipient }, s);
    return { id: String(doc._id) };
  });

  const url = `${appUrl()}/sign/${token}`;
  const expiresAt = new Date(Date.now() + LINK_DAYS * 86400000).toISOString();
  let emailSent = false, emailNote = "";
  const settings: any = await documentEmailSettings(d.workspaceId);
  if (replay) emailNote = "already_sent";
  else if (settings.simulated) emailNote = "simulated";
  else if (!settings.enabled) emailNote = "not_configured";
  else {
    try {
      const provider: any = documentProvider();
      if (!isLiveEmailProvider(provider?.name)) emailNote = "not_configured";
      else {
        const greeting = recipientName || client?.companyName || "there";
        const subject = `Please sign: ${d.title} — ${d.documentNumber}`.replace(/[\r\n]+/g, " ");
        const plain = `Hello ${greeting},\n\n${settings.fromName} has asked you to review and sign "${d.title}" (${d.documentNumber}).\n${message ? `\n${message}\n` : ""}\nOpen this private link to review and sign:\n${url}\n\nThe link works for ${LINK_DAYS} days.`;
        const html = renderEmailLayout({
          brandName: settings.fromName,
          external: true,
          title: subject,
          signOff: "",
          reason: "You received this email because a document was sent to you for signature.",
          bodyHtml:
            paragraphHtml(`Hello ${esc(greeting)},`) +
            paragraphHtml(`<strong>${esc(settings.fromName)}</strong> has asked you to review and sign <strong>${esc(d.title)}</strong> (${esc(d.documentNumber)}).`) +
            (message ? paragraphHtml(esc(message)) : "") +
            paragraphHtml(`The link is private and works for ${LINK_DAYS} days. If the link does not open, copy this address into your browser:<br>${linkHtml(url)}`),
          cta: { text: "Review and sign", url },
        });
        await provider.send({ workspaceId: String(d.workspaceId), to: recipient, replyTo: settings.replyTo || undefined, subject, text: plain, html });
        emailSent = true;
      }
    } catch (e: any) {
      emailNote = "failed";
      console.error("[clientDocuments/signing] email", e?.message);
    }
  }
  return { id: String(d._id), signingUrl: url, emailSent, emailNote, expiresAt };
}

// ───────────────────────── what the detail screen needs ─────────────────────────
export async function signingState(d: any, v: any, files: any[], allowed: boolean) {
  const original: any = files.find((f) => String(f._id) === String(v.originalFileId));
  const canSign =
    allowed && d.sourceMode === "upload" && v.executionStatus !== "Signed" && visibleStatus(v) !== "Expired" &&
    original?.mimeType === "application/pdf" && !["SENDING", "UNCERTAIN"].includes(v.emailDispatch?.state);
  const r: any = await SR.findOne({ versionId: v._id }).sort({ createdAt: -1 }).select("status signerName signerEmail expiresAt createdAt viewedAt signedAt").lean();
  const request = r
    ? { status: r.status === "pending" && new Date(r.expiresAt) <= new Date() ? "expired" : r.status === "processing" ? "pending" : r.status,
        signerName: r.signerName || null, signerEmail: r.signerEmail, expiresAt: r.expiresAt, sentAt: r.createdAt, viewedAt: r.viewedAt || null, signedAt: r.signedAt || null }
    : null;
  return { canSign, request };
}

// ───────────────────────── public (client) side ─────────────────────────
async function findRequest(token: string) {
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(String(token))) fail(404, "NOT_FOUND", "This signing link is not valid.");
  const r: any = await SR.findOne({ tokenHash: hashToken(token) });
  if (!r) fail(404, "NOT_FOUND", "This signing link is not valid.");
  return r;
}
const linkState = (r: any) =>
  r.status === "signed" ? "signed" : r.status === "revoked" ? "revoked" : new Date(r.expiresAt) <= new Date() ? "expired" : "pending";

async function loadForRequest(r: any) {
  const d: any = await D.findOne({ _id: r.documentId, workspaceId: r.workspaceId });
  const v: any = d && (await V.findOne({ _id: r.versionId, documentId: d._id, workspaceId: d.workspaceId }));
  if (!d || !v) fail(404, "NOT_FOUND", "This signing link is not valid.");
  const client: any = await Client.findOne({ _id: d.clientId, workspaceId: d.workspaceId });
  return { d, v, client };
}

export async function publicView(token: string) {
  const r = await findRequest(token);
  let st = linkState(r);
  const { d, v } = await loadForRequest(r);
  if (st === "pending" && (v.executionStatus === "Signed" || d.archivedAt || String(d.currentVersionId) !== String(v._id))) st = "revoked";
  const settings: any = await documentEmailSettings(d.workspaceId);
  const out: any = {
    status: st, title: d.title, documentNumber: d.documentNumber, versionNumber: v.versionNumber,
    from: settings.fromName, signerName: r.signerName || "", signerEmail: r.signerEmail,
    expiresAt: r.expiresAt, companySignedBy: v.companySignedByName || null,
  };
  if (st === "pending") {
    if (!r.viewedAt) await SR.updateOne({ _id: r._id, viewedAt: null }, { $set: { viewedAt: new Date() } });
    const file = await originalPdf(d, v);
    out.pdfUrl = await getPresignedDownloadUrl({ key: file.key, previewMimeType: "application/pdf", expiresInSeconds: 900 });
  } else if (st === "signed" && v.signedFileId) {
    const f: any = await FileAsset.findOne({ _id: v.signedFileId, workspaceId: d.workspaceId, status: "confirmed" });
    if (f) out.signedUrl = await getPresignedDownloadUrl({ key: f.key, downloadFileName: f.originalName, expiresInSeconds: 600 });
  }
  return out;
}

export async function publicSign(req: Request, token: string) {
  const b = req.body || {};
  if (b.consent !== true) fail(400, "VALIDATION_ERROR", "Please confirm that you agree to sign electronically.");
  const name = text(b.signerName, "signerName", 200, true);
  const img = image(b.signatureDataUrl);
  const r0 = await findRequest(token);
  const claimed: any = await SR.findOneAndUpdate(
    { _id: r0._id, status: "pending", expiresAt: { $gt: new Date() } },
    { $set: { status: "processing" } }, { returnDocument: "after" },
  );
  if (!claimed) fail(409, "LINK_UNAVAILABLE", "This signing link has expired, was replaced, or has already been used.");
  let asset: any = null;
  try {
    const { d, v, client } = await loadForRequest(claimed);
    if (String(d.currentVersionId) !== String(v._id)) fail(409, "LINK_UNAVAILABLE", "A newer version of this document exists. Ask the sender for a new link.");
    assertSignable(d, v);
    const file = await originalPdf(d, v);
    const original = await getObjectBytes(file.key);
    const originalSha256 = sha256(original);
    const company: any = await SIG.findOne({ versionId: v._id }).lean();
    const signedAt = new Date(), ip = ipOf(req);
    const list: any[] = [];
    if (company) list.push({ role: "Company", name: company.name, email: company.email, signedAt: company.signedAt, ip: company.ip, imageDataUrl: company.imageDataUrl });
    list.push({ role: "Client", name, email: claimed.signerEmail, signedAt, ip, imageDataUrl: img });
    const stamped = await stampSignaturePage(original, metaOf(d, v, client, originalSha256), list);
    asset = await storeSigned(d, v, stamped, { id: d.createdBy || d.ownerId, model: d.createdByModel || d.ownerModel || "User" });
    await clientModuleWrite(async (s) => {
      const dd: any = await D.findOne({ _id: d._id }).session(s ?? null);
      const vv: any = await V.findOne({ _id: v._id }).session(s ?? null);
      if (!dd || !vv || vv.executionStatus === "Signed") fail(409, "LINK_UNAVAILABLE", "This document was already signed.");
      const link: any = await L.findOne({ fileId: asset._id, versionId: vv._id, role: "signedEvidence" }).session(s ?? null);
      if (!link) fail(409, "LINK_UNAVAILABLE", "The signed copy could not be linked.");
      link.claimedAt = new Date();
      await link.save({ session: s });
      vv.signedFileId = asset._id; vv.signedByName = name; vv.signedByEmail = claimed.signerEmail;
      vv.signedAt = signedAt; vv.recordedSignedAt = new Date(); vv.executionStatus = "Signed";
      snapshot(dd, client, vv);
      dd.latestSignedVersionId = vv._id;
      dd.revision += 1; vv.revision += 1;
      await dd.save({ session: s });
      await vv.save({ session: s });
      await E.create([{
        workspaceId: dd.workspaceId, documentId: dd._id, versionId: vv._id, action: "signed-by-client",
        actorModel: "ExternalSigner", actorName: name,
        detail: { signerName: name, signerEmail: claimed.signerEmail, ip, fileId: String(asset._id), originalSha256 },
      }], { session: s });
      await SR.updateOne({ _id: claimed._id }, { $set: { status: "signed", signedAt, signerName: name, signerIp: ip, signerUserAgent: String(req.headers["user-agent"] || "").slice(0, 300) } }, { session: s });
    });
    try {
      await createActivityNotification({
        workspaceId: String(d.workspaceId), actorId: null,
        baseRecipientIds: [String(d.ownerId || ""), String(d.createdBy || "")].filter(Boolean),
        event: "contracts.signed", title: "Document signed",
        message: `${name} signed ${d.title} (${d.documentNumber}).`,
        link: `/dashboard/client-documents/${d._id}`,
      });
    } catch (e: any) { console.error("[clientDocuments/signing] notify", e?.message); }
    return { ok: true };
  } catch (e) {
    if (asset) await discardSigned(asset);
    await SR.updateOne({ _id: claimed._id, status: "processing" }, { $set: { status: "pending" } });
    throw e;
  }
}

// ───────────────────────── preview of the document as it stands (any time) ─────────────────────────
// Builds the PDF with the signature page for whatever signatures exist so far. Nothing is saved.
export async function previewSigned(req: Request): Promise<Buffer> {
  await assertAccess(req, "read");
  const { d, client } = await getDocument(req, req.params.id);
  const v = await current(d);
  const file = await originalPdf(d, v);
  const company: any = await SIG.findOne({ versionId: v._id }).lean();
  if (!company) fail(404, "NOT_FOUND", "Nobody has signed this version yet.");
  const original = await getObjectBytes(file.key);
  return stampSignaturePage(original, metaOf(d, v, client, sha256(original)), [
    { role: "Company", name: company.name, email: company.email, signedAt: company.signedAt, ip: company.ip, imageDataUrl: company.imageDataUrl },
  ], { preview: true, pendingRole: "Client" });
}
