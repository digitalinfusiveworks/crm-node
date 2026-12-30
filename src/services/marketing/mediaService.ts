import mongoose from 'mongoose';
import MarketingMedia, { IMarketingMedia } from '../../models/MarketingMedia';
import MarketingPost from '../../models/MarketingPost';
import { buildObjectKey, deleteObject, getBucketName, getPresignedDownloadUrl, getPresignedUploadUrl, headObject, readObjectHeader, s3Configured } from '../s3Service';
import { Actor } from './http';
import { AuditCtx, recordAudit } from './auditService';
import { fail, notFound } from './errors';
import { MediaLike } from './postRules';

/**
 * Media (handover §6.2): upload goes straight to private object storage by presigned URL;
 * Express never sees the bytes. `complete` then verifies the object really exists, really
 * is what it claims (magic bytes, not the client's say-so) and fits the limits.
 *
 * Deliberately excluded: SVG, HTML, scripts, executables. The storage serves files back
 * into browsers and to third-party platforms, and an "image" that can carry <script> is
 * stored XSS.
 */
const MB = 1024 * 1024;
export const MEDIA_RULES: Record<string, { kind: 'image' | 'video'; maxBytes: number }> = {
  'image/jpeg': { kind: 'image', maxBytes: 20 * MB },
  'image/png': { kind: 'image', maxBytes: 20 * MB },
  'image/webp': { kind: 'image', maxBytes: 20 * MB },
  'image/gif': { kind: 'image', maxBytes: 20 * MB },
  'video/mp4': { kind: 'video', maxBytes: 500 * MB },
  'video/quicktime': { kind: 'video', maxBytes: 500 * MB },
};

/** Does the first block of the file match what the client said it is? */
export function matchesMagicBytes(mime: string, head: Buffer): boolean {
  if (head.length < 12) return false;
  switch (mime) {
    case 'image/jpeg': return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'image/png': return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/gif': return head.subarray(0, 4).toString('ascii') === 'GIF8';
    case 'image/webp': return head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP';
    case 'video/mp4': case 'video/quicktime': return head.subarray(4, 8).toString('ascii') === 'ftyp';
    default: return false;
  }
}

export function validateUploadRequest(mimeType: string, sizeBytes: number): { kind: 'image' | 'video' } {
  const rule = MEDIA_RULES[mimeType];
  if (!rule) return fail('MEDIA_VALIDATION_FAILED', `${mimeType || 'That'} files are not supported. Use JPEG, PNG, WebP, GIF, MP4 or MOV.`);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return fail('MEDIA_VALIDATION_FAILED', 'The file is empty.');
  if (sizeBytes > rule.maxBytes) return fail('MEDIA_VALIDATION_FAILED', `That file is over the ${Math.round(rule.maxBytes / MB)} MB limit for ${rule.kind}s.`);
  return { kind: rule.kind };
}

const needStorage = () => { if (!s3Configured()) fail('PROVIDER_NOT_ENABLED', 'File storage is not configured on this server.'); };

export async function requestUpload(ctx: AuditCtx, p: { filename: string; mimeType: string; sizeBytes: number; altText?: string }) {
  needStorage();
  const { kind } = validateUploadRequest(p.mimeType, p.sizeBytes);
  const storageKey = buildObjectKey({ workspaceId: ctx.workspaceId, module: 'marketingMedia', fileName: p.filename });
  const media = await MarketingMedia.create({
    workspaceId: ctx.workspaceId, storageKey, bucket: getBucketName(), filename: p.filename.slice(0, 200), mimeType: p.mimeType, sizeBytes: p.sizeBytes, kind,
    altText: (p.altText ?? '').slice(0, 1000), status: 'pending', uploadedBy: ctx.actor?.id ?? null, uploadedByModel: ctx.actor?.model ?? null,
  });
  const uploadUrl = await getPresignedUploadUrl({ key: storageKey, contentType: p.mimeType });
  return { mediaId: String(media._id), uploadUrl, expiresInSeconds: 300 };
}

export async function completeUpload(ctx: AuditCtx, mediaId: string, hints: { width?: number; height?: number; durationSec?: number } = {}) {
  needStorage();
  const media = await MarketingMedia.findOne({ _id: mediaId, workspaceId: ctx.workspaceId, status: { $in: ['pending', 'rejected'] } });
  if (!media) return notFound('Upload');
  const reject = async (why: string) => {
    await MarketingMedia.updateOne({ _id: media._id }, { $set: { status: 'rejected', rejectReason: why } });
    try { await deleteObject(media.storageKey); } catch { /* best effort — an orphan is cleaned by the reaper */ }
    return fail('MEDIA_VALIDATION_FAILED', why);
  };
  const head = await headObject(media.storageKey);
  if (!head) return fail('MEDIA_VALIDATION_FAILED', 'The upload did not arrive. Try uploading again.');
  const rule = MEDIA_RULES[media.mimeType];
  if (!rule || head.sizeBytes > rule.maxBytes) return reject('The uploaded file is larger than allowed.');
  if (head.contentType && head.contentType !== media.mimeType) return reject('The file type does not match what was declared.');
  const bytes = await readObjectHeader(media.storageKey);
  if (!matchesMagicBytes(media.mimeType, bytes)) return reject('The file contents do not match its type.');
  const num = (n: unknown, max: number) => (typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= max ? Math.round(n) : null);
  media.sizeBytes = head.sizeBytes;
  media.width = num(hints.width, 20_000);
  media.height = num(hints.height, 20_000);
  media.durationSec = num(hints.durationSec, 36_000);
  media.status = 'ready';
  media.rejectReason = null;
  await media.save();
  await recordAudit(ctx, 'media.uploaded', 'media', media._id, { kind: media.kind, mimeType: media.mimeType, sizeBytes: media.sizeBytes });
  return media;
}

/** By default only usable (ready) files. `status: 'all'` also lists uploads still pending and rejected ones (with the reason) so a failed file is visible, never silently missing; deleted files never appear. */
export async function listMedia(workspaceId: string, o: { kind?: string; limit: number; before?: Date; status?: 'ready' | 'all' }) {
  const f: Record<string, any> = { workspaceId, status: o.status === 'all' ? { $in: ['ready', 'pending', 'rejected'] } : 'ready' };
  if (o.kind === 'image' || o.kind === 'video') f.kind = o.kind;
  if (o.before) f.createdAt = { $lt: o.before };
  return MarketingMedia.find(f).sort({ createdAt: -1 }).limit(o.limit + 1);
}

export async function mediaPreviewUrl(m: IMarketingMedia, ttlSeconds = 600): Promise<string | null> {
  if (!s3Configured() || m.status !== 'ready') return null;
  return getPresignedDownloadUrl({ key: m.storageKey, previewMimeType: m.mimeType, expiresInSeconds: ttlSeconds });
}

export const publicMedia = (m: IMarketingMedia, url: string | null = null) => ({
  id: String(m._id), filename: m.filename, mimeType: m.mimeType, kind: m.kind, sizeBytes: m.sizeBytes, width: m.width ?? null, height: m.height ?? null,
  durationSec: m.durationSec ?? null, altText: m.altText ?? '', status: m.status, rejectReason: m.status === 'rejected' ? m.rejectReason ?? null : null, createdAt: m.createdAt, url,
});

/** Media for a post target, in the order the author chose, all from THIS workspace. */
export async function loadMedia(workspaceId: string, ids: Array<string | mongoose.Types.ObjectId>): Promise<IMarketingMedia[]> {
  if (!ids.length) return [];
  const rows = await MarketingMedia.find({ _id: { $in: ids }, workspaceId, status: { $ne: 'deleted' } });
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  const out: IMarketingMedia[] = [];
  for (const id of ids) { const m = byId.get(String(id)); if (!m) return fail('MEDIA_VALIDATION_FAILED', 'A selected file no longer exists.'); out.push(m); }
  return out;
}
export const toMediaLike = (m: IMarketingMedia): MediaLike => ({ id: String(m._id), kind: m.kind, mimeType: m.mimeType, sizeBytes: m.sizeBytes, width: m.width, height: m.height, durationSec: m.durationSec, status: m.status });

/**
 * Retention for uploads. Abandoned uploads (the browser PUT never happened) are removed after 24 h; rejected records keep
 * their explanation for 7 days; deleted records are purged after 30 days. Files that posts still use are never touched:
 * only `pending`, `rejected` and `deleted` rows are considered, and `ready` files go only through deleteMedia's guard.
 */
export async function reapMedia(now = new Date()): Promise<{ abandoned: number; purged: number }> {
  const day = 86_400_000;
  const stale = await MarketingMedia.find({ status: 'pending', createdAt: { $lt: new Date(now.getTime() - day) } }).limit(200);
  for (const m of stale) { await deleteObject(m.storageKey).catch(() => null); m.status = 'deleted'; m.deletedAt = now; await m.save(); }
  const rejected = await MarketingMedia.deleteMany({ status: 'rejected', updatedAt: { $lt: new Date(now.getTime() - 7 * day) } });
  const deleted = await MarketingMedia.deleteMany({ status: 'deleted', deletedAt: { $lt: new Date(now.getTime() - 30 * day) } });
  return { abandoned: stale.length, purged: (rejected.deletedCount ?? 0) + (deleted.deletedCount ?? 0) };
}

export async function deleteMedia(ctx: AuditCtx, mediaId: string): Promise<void> {
  const media = await MarketingMedia.findOne({ _id: mediaId, workspaceId: ctx.workspaceId, status: { $ne: 'deleted' } });
  if (!media) return notFound('File');
  const inUse = await MarketingPost.countDocuments({ workspaceId: ctx.workspaceId, isDeleted: false, status: { $in: ['pending_approval', 'approved', 'scheduled', 'publishing'] }, 'targets.mediaIds': media._id });
  if (inUse) return fail('INVALID_STATE', `This file is used by ${inUse} post(s) that are waiting to publish. Remove it from them first.`, { posts: inUse });
  media.status = 'deleted'; media.deletedAt = new Date();
  await media.save();
  try { await deleteObject(media.storageKey); } catch (e) { console.error('[marketing/media] storage delete failed', media.storageKey, (e as any)?.message); }
  await recordAudit(ctx, 'media.deleted', 'media', media._id, { filename: media.filename });
}

export type { Actor };
