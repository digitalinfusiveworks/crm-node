import { Request, RequestHandler, Response } from 'express';
import mongoose from 'mongoose';
import MarketingAuditEvent from '../models/MarketingAuditEvent';
import MarketingConnection from '../models/MarketingConnection';
import MarketingContact from '../models/MarketingContact';
import MarketingImport from '../models/MarketingImport';
import MarketingPost from '../models/MarketingPost';
import MarketingPublishingJob from '../models/MarketingPublishingJob';
import MarketingSegment from '../models/MarketingSegment';
import MarketingWhatsAppCampaign from '../models/MarketingWhatsAppCampaign';
import MarketingWhatsAppTemplate from '../models/MarketingWhatsAppTemplate';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import { CAPABILITIES, LIMITS, PROVIDER_LABEL, POST_STATUSES, providerEnabled } from '../config/marketing';
import { hasModulePermission } from '../middleware/auth';
import { csvRow } from '../utils/csv';
import { s3Configured } from './../services/s3Service';
import * as ai from '../services/marketing/aiService';
import * as analytics from '../services/marketing/analyticsService';
import * as audience from '../services/marketing/audienceService';
import * as auto from '../services/marketing/automationService';
import { auditCtx, recordAudit, redactMeta } from '../services/marketing/auditService';
import * as campaigns from '../services/marketing/campaignService';
import * as conns from '../services/marketing/connectionService';
import { MarketingError, fail, notFound, sendError } from '../services/marketing/errors';
import { accepted, actorOf, afterCursor, created, ok, pageOf, parseLimit, workspaceOf } from '../services/marketing/http';
import * as inbox from '../services/marketing/inboxService';
import * as media from '../services/marketing/mediaService';
import { parseRange } from '../services/marketing/metrics';
import * as oauth from '../services/marketing/oauthService';
import * as ops from '../services/marketing/opsService';
import * as pub from '../services/marketing/publishingService';
import { directory, effectiveCapabilities } from '../services/marketing/providers/registry';
import { getSettings, publicSettings, updateSettings } from '../services/marketing/settingsService';
import { tokenKeyConfigured } from '../services/marketing/tokenCrypto';
import { handleVerification, ingestMetaWebhook, replayWebhookEvent, webhookHealth } from '../services/marketing/webhookService';
import * as wa from '../services/marketing/whatsappService';
import { bool, body, escapeRegex, int, isObject, oneOf, str } from '../services/marketing/validate';

/** Controllers are thin: parse → call a service → shape the envelope. Policy lives in services/marketing/*. */
const h = (tag: string, fn: (req: Request, res: Response) => Promise<void>): RequestHandler => async (req, res) => { try { await fn(req, res); } catch (e) { sendError(res, e, tag); } };
const ws = workspaceOf;
/** Express 5 types a route param as string | string[]; ours are always single values. */
const P = (req: Request, key = 'id'): string => String(req.params[key]);
const ids = (v: unknown): string[] | undefined => (typeof v === 'string' && v ? v.split(',').filter((x) => mongoose.isValidObjectId(x)).slice(0, 50) : undefined);
const range = (req: Request) => { try { return parseRange(req.query.from, req.query.to); } catch (e: any) { return fail('VALIDATION_ERROR', e.message, { field: 'from' }); } };
const version = (req: Request): number | undefined => { const v = req.headers['if-match']; const n = typeof v === 'string' ? Number(v.replace(/"/g, '')) : NaN; return Number.isInteger(n) ? n : undefined; };
const nameOf = async (req: Request): Promise<string> => { const a = actorOf(req); const d: any = a.model === 'TeamMember' ? await TeamMember.findById(a.id).select('name').lean() : await User.findById(a.id).select('name').lean(); return String(d?.name ?? ''); };
const canSelfApprove = async (req: Request) => actorOf(req).isOwner || (await (async () => { const m: any = await TeamMember.findById(actorOf(req).id).select('role').populate('role', 'accessLevel').lean(); return m?.role?.accessLevel === 'Admin'; })());
const csv = (res: Response, name: string, header: string[], rows: any[][]) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}"`); res.write('\uFEFF'); res.write(csvRow(header)); for (const r of rows) res.write(csvRow(r)); res.end(); };

// ── Overview & capabilities ─────────────────────────────────────────────────
export const getOverview = h('[mkt/overview]', async (req, res) => { const r = range(req); ok(res, await analytics.overview(ws(req), r, ids(req.query.connectionIds))); });
export const getTimeseries = h('[mkt/timeseries]', async (req, res) => ok(res, await analytics.timeseries(ws(req), range(req), str(req.query.metric ?? 'published_posts', 'metric', { max: 40 }), ids(req.query.connectionIds))));

export const getCapabilities = h('[mkt/capabilities]', async (req, res) => {
  const w = ws(req); const [list, settings] = await Promise.all([conns.listConnections(w), getSettings(w)]);
  const matrix = CAPABILITIES.map((c) => ({ capability: c, connectionIds: list.filter((x) => x.capabilities.includes(c)).map((x) => x.id) }));
  ok(res, {
    capabilities: matrix, connections: list.map((c) => ({ id: c.id, provider: c.provider, displayName: c.displayName, status: c.status, capabilities: c.capabilities, unavailable: c.unavailableCapabilities })),
    features: { sandbox: providerEnabled('sandbox'), storage: s3Configured(), ai: ai.aiProvider() ? true : false, aiEnabled: settings.ai.enabled, webhooks: !!process.env.META_APP_SECRET && !!process.env.META_WEBHOOK_VERIFY_TOKEN, tokenEncryption: tokenKeyConfigured() || process.env.NODE_ENV !== 'production', automationPaused: settings.automation.globalPause },
    pausedProviders: settings.pausedProviders, limits: { maxTargets: LIMITS.MAX_TARGETS_PER_POST, maxMedia: LIMITS.MAX_MEDIA_PER_TARGET, importRows: LIMITS.IMPORT_MAX_ROWS, aiPromptChars: LIMITS.AI_PROMPT_MAX_CHARS },
  });
});

// ── Connections / integrations ──────────────────────────────────────────────
export const listConnectionsH = h('[mkt/connections]', async (req, res) => ok(res, await conns.listConnections(ws(req), { includeDisconnected: req.query.includeDisconnected === 'true' })));
export const getIntegrations = h('[mkt/integrations]', async (req, res) => ok(res, { directory: directory(), connections: await conns.listConnections(ws(req)) }));
export const startOAuth = h('[mkt/oauth/start]', async (req, res) => {
  const family = String(P(req, 'provider'));
  if (family === 'sandbox') { const c = await oauth.connectSandbox(req); return created(res, { connected: true, connections: c.map((x) => conns.publicConnection(x)) }); }
  ok(res, await oauth.startOAuth(ws(req), actorOf(req), family));
});
export const reconnect = h('[mkt/reconnect]', async (req, res) => {
  const c = await conns.loadConnection(ws(req), P(req));
  const family = c.oauthFamily === 'sandbox' ? 'sandbox' : c.oauthFamily;
  if (family === 'sandbox') { await MarketingConnection.updateOne({ _id: c._id }, { $set: { status: 'connected', statusReason: null } }); return ok(res, { connected: true }); }
  ok(res, await oauth.startOAuth(ws(req), actorOf(req), family, { reconnectConnectionId: String(c._id) }));
});
export const disconnectH = h('[mkt/disconnect]', async (req, res) => {
  if (req.body?.confirm !== true && req.query.confirm !== 'true') return fail('VALIDATION_ERROR', 'Confirm the disconnect to continue.', { field: 'confirm' });
  ok(res, { ...(await conns.disconnect(auditCtx(req), P(req))), note: 'Cubigent has forgotten its access to this account. To fully remove the app, also remove it in the platform\'s own settings.' });
});
export const oauthCallback: RequestHandler = async (req, res) => { const r = await oauth.handleCallback(String(P(req, 'provider')), req.query as any); res.redirect(302, r.redirectTo); };
export const integrationHealth = h('[mkt/health]', async (req, res) => {
  const list = await conns.listConnections(ws(req));
  ok(res, { connections: list.map((c) => ({ id: c.id, provider: c.provider, displayName: c.displayName, status: c.status, statusReason: c.statusReason, tokenState: c.tokenState, tokenExpiresAt: c.tokenExpiresAt, lastSyncedAt: c.lastSyncedAt, paused: c.paused })), webhooks: await webhookHealth(ws(req)), jobs: { queuedPosts: await MarketingPublishingJob.countDocuments({ workspaceId: ws(req), status: 'queued' }), needsDecision: await MarketingPublishingJob.countDocuments({ workspaceId: ws(req), status: 'uncertain' }), deadLettered: await MarketingPublishingJob.countDocuments({ workspaceId: ws(req), status: 'dead' }) } });
});

// ── Posts ───────────────────────────────────────────────────────────────────
function postFilter(req: Request) {
  const f: Record<string, any> = { workspaceId: ws(req), isDeleted: false };
  const q = req.query;
  if (typeof q.status === 'string' && q.status) f.status = { $in: q.status.split(',').filter((s) => (POST_STATUSES as readonly string[]).includes(s)) };
  if (typeof q.connectionId === 'string' && mongoose.isValidObjectId(q.connectionId)) f['targets.connectionId'] = q.connectionId;
  if (typeof q.campaignId === 'string' && mongoose.isValidObjectId(q.campaignId)) f.campaignId = q.campaignId;
  if (typeof q.ownerId === 'string' && mongoose.isValidObjectId(q.ownerId)) f.ownerId = q.ownerId;
  if (typeof q.contentType === 'string' && q.contentType) f.contentType = q.contentType;
  if (typeof q.q === 'string' && q.q.trim()) f.title = new RegExp(escapeRegex(q.q.trim().slice(0, 80)), 'i');
  return f;
}
export const listPosts = h('[mkt/posts]', async (req, res) => {
  const limit = parseLimit(req.query.limit);
  const rows = await MarketingPost.find({ ...postFilter(req), ...afterCursor(req.query.cursor, 'createdAt') }).sort({ createdAt: -1, _id: -1 }).limit(limit + 1);
  const page = pageOf(rows as any[], limit, 'createdAt');
  ok(res, await pub.publicPosts(ws(req), page.items as any), { nextCursor: page.nextCursor });
});
export const getPost = h('[mkt/post]', async (req, res) => { const p = await pub.loadPost(ws(req), P(req)); ok(res, { ...(await pub.publicPost(ws(req), p)), history: p.history.slice(-50) }); });
export const createPostH = h('[mkt/post/create]', async (req, res) => { const p = await pub.createPost(auditCtx(req), req.body); created(res, await pub.publicPost(ws(req), p)); });
export const updatePostH = h('[mkt/post/update]', async (req, res) => {
  const w = ws(req); const before = await pub.loadPost(w, P(req));
  const p = await pub.updatePost(auditCtx(req), P(req), req.body, version(req));
  const warnings: string[] = [];
  if (p.status === 'scheduled' && p.scheduledAt && (req.body?.scheduledAt || req.body?.local)) {
    // Collision check: another post to one of the same accounts within 5 minutes. A warning, never a block.
    const near = await MarketingPost.countDocuments({ workspaceId: w, _id: { $ne: p._id }, isDeleted: false, status: 'scheduled', 'targets.connectionId': { $in: p.targets.map((t) => t.connectionId) }, scheduledAt: { $gte: new Date(p.scheduledAt.getTime() - 300_000), $lte: new Date(p.scheduledAt.getTime() + 300_000) } });
    if (near) warnings.push(`${near} other post(s) are scheduled to the same account within 5 minutes.`);
  }
  ok(res, await pub.publicPost(w, p), { warnings, previousStatus: before.status });
});
export const deletePostH = h('[mkt/post/delete]', async (req, res) => { await pub.deletePost(auditCtx(req), P(req)); ok(res, { deleted: true }); });
export const validatePostH = h('[mkt/post/validate]', async (req, res) => ok(res, await pub.validatePost(ws(req), await pub.loadPost(ws(req), P(req)))));
export const requestApprovalH = h('[mkt/post/approval]', async (req, res) => ok(res, await pub.publicPost(ws(req), await pub.requestApproval(auditCtx(req), P(req)))));
export const approveH = h('[mkt/post/approve]', async (req, res) => ok(res, await pub.publicPost(ws(req), await pub.approvePost(auditCtx(req), P(req), { canSelfApprove: await canSelfApprove(req) }))));
export const rejectH = h('[mkt/post/reject]', async (req, res) => ok(res, await pub.publicPost(ws(req), await pub.rejectPost(auditCtx(req), P(req), req.body?.reason))));
export const scheduleH = h('[mkt/post/schedule]', async (req, res) => accepted(res, await pub.publicPost(ws(req), await pub.schedulePost(auditCtx(req), P(req), body(req) as any))));
export const publishNowH = h('[mkt/post/publish]', async (req, res) => accepted(res, await pub.publicPost(ws(req), await pub.publishNow(auditCtx(req), P(req)))));
export const cancelH = h('[mkt/post/cancel]', async (req, res) => ok(res, await pub.publicPost(ws(req), await pub.cancelPost(auditCtx(req), P(req)))));
export const restoreH = h('[mkt/post/restore]', async (req, res) => ok(res, await pub.publicPost(ws(req), await pub.restorePost(auditCtx(req), P(req)))));
export const duplicateH = h('[mkt/post/duplicate]', async (req, res) => created(res, await pub.publicPost(ws(req), await pub.duplicatePost(auditCtx(req), P(req)))));
export const retryTargetH = h('[mkt/post/retry]', async (req, res) => accepted(res, await pub.publicPost(ws(req), await pub.retryTarget(auditCtx(req), P(req), P(req, 'targetId')))));
export const resolveJobH = h('[mkt/job/resolve]', async (req, res) => ok(res, await pub.publicPost(ws(req), await pub.resolveUncertain(auditCtx(req), P(req), req.body?.outcome, req.body?.providerPostId))));

export const getCalendar = h('[mkt/calendar]', async (req, res) => {
  const r = range(req);
  const rows = await MarketingPost.find({ ...postFilter(req), scheduledAt: { $gte: r.from, $lte: r.to } }).sort({ scheduledAt: 1 }).limit(500);
  ok(res, await pub.publicPosts(ws(req), rows), { truncated: rows.length === 500 });
});
export const getQueue = h('[mkt/queue]', async (req, res) => {
  const limit = parseLimit(req.query.limit);
  const rows = await MarketingPost.find({ ...postFilter(req), ...afterCursor(req.query.cursor, 'updatedAt') }).sort({ updatedAt: -1, _id: -1 }).limit(limit + 1);
  const page = pageOf(rows as any[], limit, 'updatedAt');
  const counts = await MarketingPost.aggregate([{ $match: { workspaceId: new mongoose.Types.ObjectId(ws(req)), isDeleted: false } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  ok(res, await pub.publicPosts(ws(req), page.items as any), { nextCursor: page.nextCursor, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) });
});

// ── Media ───────────────────────────────────────────────────────────────────
export const mediaUploadUrl = h('[mkt/media/url]', async (req, res) => { const b = body(req); created(res, await media.requestUpload(auditCtx(req), { filename: str(b.filename, 'filename', { max: 200 }), mimeType: str(b.mimeType, 'mimeType', { max: 100 }), sizeBytes: int(b.sizeBytes, 'sizeBytes', { min: 1 }), altText: typeof b.altText === 'string' ? b.altText : undefined })); });
export const mediaComplete = h('[mkt/media/complete]', async (req, res) => { const b = body(req); const m = await media.completeUpload(auditCtx(req), str(b.mediaId, 'mediaId'), { width: b.width, height: b.height, durationSec: b.durationSec }); ok(res, media.publicMedia(m, await media.mediaPreviewUrl(m))); });
export const listMediaH = h('[mkt/media]', async (req, res) => { const limit = parseLimit(req.query.limit, 40); const rows = await media.listMedia(ws(req), { kind: String(req.query.kind ?? ''), limit, status: req.query.status === 'all' ? 'all' : 'ready' }); const items = rows.slice(0, limit); ok(res, await Promise.all(items.map(async (m) => media.publicMedia(m, await media.mediaPreviewUrl(m)))), { hasMore: rows.length > limit }); });
export const deleteMediaH = h('[mkt/media/delete]', async (req, res) => { await media.deleteMedia(auditCtx(req), P(req)); ok(res, { deleted: true }); });

// ── Inbox & comments ────────────────────────────────────────────────────────
export const listConversationsH = h('[mkt/convos]', async (req, res) => { const q = req.query as any; const r = await inbox.listConversations(ws(req), actorOf(req).id, { status: q.status, connectionId: q.connectionId, assignee: q.assignee, unread: q.unread === 'true', q: q.q, cursor: q.cursor, limit: parseLimit(q.limit) }); ok(res, r.items, { nextCursor: r.nextCursor, stats: await inbox.inboxStats(ws(req), actorOf(req).id) }); });
export const getConversationH = h('[mkt/convo]', async (req, res) => { const c = await inbox.loadConversation(ws(req), P(req)); const conn = await MarketingConnection.findById(c.connectionId).select('provider displayName status sandbox scopes').lean(); ok(res, inbox.publicConversation(c, conn, (await getSettings(ws(req))).pausedProviders)); });
export const listMessagesH = h('[mkt/messages]', async (req, res) => { const r = await inbox.listMessages(ws(req), P(req), { cursor: req.query.cursor, limit: parseLimit(req.query.limit, 40) }); ok(res, r.items, { nextCursor: r.nextCursor }); });
export const sendReplyH = h('[mkt/reply]', async (req, res) => created(res, await inbox.sendReply(auditCtx(req), P(req), body(req))));
export const updateConversationH = h('[mkt/convo/update]', async (req, res) => ok(res, await inbox.updateConversation(auditCtx(req), P(req), body(req))));
export const addNoteH = h('[mkt/note]', async (req, res) => created(res, await inbox.addNote(auditCtx(req), P(req), req.body?.text, await nameOf(req))));
export const markReadH = h('[mkt/read]', async (req, res) => { await inbox.markRead(ws(req), P(req)); ok(res, { read: true }); });
export const createLeadH = h('[mkt/lead]', async (req, res) => ok(res, await inbox.createLeadFromConversation(auditCtx(req), P(req))));
export const listCommentsH = h('[mkt/comments]', async (req, res) => { const q = req.query as any; const r = await inbox.listComments(ws(req), { status: q.status, connectionId: q.connectionId, assignee: q.assignee, q: q.q, cursor: q.cursor, limit: parseLimit(q.limit) }, actorOf(req).id); ok(res, r.items, { nextCursor: r.nextCursor }); });
export const updateCommentH = h('[mkt/comment/update]', async (req, res) => ok(res, await inbox.updateComment(auditCtx(req), P(req), body(req))));
export const replyCommentH = h('[mkt/comment/reply]', async (req, res) => created(res, await inbox.replyToComment(auditCtx(req), P(req), req.body?.text)));
export const moderateCommentH = h('[mkt/comment/moderate]', async (req, res) => ok(res, await inbox.moderateComment(auditCtx(req), P(req), req.body?.action)));
export const savedReplies = h('[mkt/saved-replies]', async (req, res) => ok(res, publicSettings(await getSettings(ws(req))).savedReplies));

/** Dev/QA only: push a simulated customer message or comment through the real ingest path. Refused unless the sandbox is on. */
export const simulateInbound = h('[mkt/simulate]', async (req, res) => {
  if (!providerEnabled('sandbox')) return fail('PROVIDER_NOT_ENABLED', 'The sandbox is switched off on this server.');
  const b = body(req); const c = await conns.loadConnection(ws(req), str(b.connectionId, 'connectionId'));
  if (!c.sandbox) return fail('VALIDATION_ERROR', 'Only sandbox accounts can receive simulated messages.');
  const at = new Date(); const id = `sim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  if (b.kind === 'comment') { const cm = await inbox.ingestComment(c, { providerCommentId: id, providerPostId: 'sim_post', authorId: 'sim_user', authorName: String(b.name || 'Sample Customer'), text: String(b.text || 'Is this available?'), at }); await auto.enqueueEvent(ws(req), { kind: 'comment', provider: 'sandbox', providerAccountId: c.providerAccountId, authorId: 'sim_user', authorName: String(b.name || 'Sample Customer'), connectionId: String(c._id), eventId: id, text: String(b.text || ''), contactKey: 'sim_user', commentId: cm ? String(cm._id) : null }); return created(res, { simulated: 'comment' }); }
  const r = await inbox.ingestMessage(c, { providerUserId: 'sim_user', providerMessageId: id, text: String(b.text || 'Hi, could you share pricing?'), at, name: String(b.name || 'Sample Customer') });
  created(res, { simulated: 'message', conversationId: r ? String(r.conversation._id) : null });
});

// ── WhatsApp ────────────────────────────────────────────────────────────────
export const listTemplates = h('[mkt/wa/templates]', async (req, res) => { const f: Record<string, any> = { workspaceId: ws(req) }; if (req.query.status) f.status = String(req.query.status).toUpperCase(); if (req.query.connectionId && mongoose.isValidObjectId(String(req.query.connectionId))) f.connectionId = req.query.connectionId; ok(res, (await MarketingWhatsAppTemplate.find(f).sort({ name: 1 }).limit(300)).map(wa.publicTemplate)); });
export const syncTemplatesH = h('[mkt/wa/sync]', async (req, res) => ok(res, await wa.syncTemplates(auditCtx(req), str(req.body?.connectionId, 'connectionId'))));
export const testSendH = h('[mkt/wa/test]', async (req, res) => created(res, await wa.testSend(auditCtx(req), req.body)));
export const listWaCampaigns = h('[mkt/wa/campaigns]', async (req, res) => { const f: Record<string, any> = { workspaceId: ws(req), isDeleted: false }; if (req.query.status) f.status = String(req.query.status); const rows = await MarketingWhatsAppCampaign.find(f).sort({ createdAt: -1 }).limit(100); ok(res, rows.map(wa.publicCampaign), { stats: await wa.whatsappStats(ws(req)) }); });
export const createWaCampaign = h('[mkt/wa/create]', async (req, res) => created(res, wa.publicCampaign(await wa.createCampaign(auditCtx(req), req.body))));
export const getWaCampaign = h('[mkt/wa/get]', async (req, res) => ok(res, wa.publicCampaign(await wa.loadCampaign(ws(req), P(req)))));
export const updateWaCampaign = h('[mkt/wa/update]', async (req, res) => ok(res, wa.publicCampaign(await wa.updateCampaign(auditCtx(req), P(req), body(req)))));
export const deleteWaCampaign = h('[mkt/wa/delete]', async (req, res) => { await wa.deleteCampaign(auditCtx(req), P(req)); ok(res, { deleted: true }); });
export const validateWaCampaign = h('[mkt/wa/validate]', async (req, res) => { const r = await wa.validateCampaign(auditCtx(req), P(req)); ok(res, { campaign: wa.publicCampaign(r.campaign), excludedSample: r.excludedSample, canSchedule: r.canSchedule, frequencyCap: r.frequencyCap }); });
export const scheduleWaCampaign = h('[mkt/wa/schedule]', async (req, res) => accepted(res, wa.publicCampaign(await wa.scheduleCampaign(auditCtx(req), P(req), body(req) as any))));
export const pauseWaCampaign = h('[mkt/wa/pause]', async (req, res) => ok(res, wa.publicCampaign(await wa.pauseCampaign(auditCtx(req), P(req)))));
export const resumeWaCampaign = h('[mkt/wa/resume]', async (req, res) => ok(res, wa.publicCampaign(await wa.resumeCampaign(auditCtx(req), P(req)))));
export const cancelWaCampaign = h('[mkt/wa/cancel]', async (req, res) => { const r = await wa.cancelCampaign(auditCtx(req), P(req)); ok(res, { campaign: wa.publicCampaign(r.campaign), cancelledRecipients: r.cancelledRecipients, note: r.note }); });
export const waReport = h('[mkt/wa/report]', async (req, res) => ok(res, await wa.campaignReport(ws(req), P(req))));
export const waRecipients = h('[mkt/wa/recipients]', async (req, res) => ok(res, await wa.listRecipients(ws(req), P(req), { status: req.query.status as string | undefined, limit: parseLimit(req.query.limit, 50), skip: Math.max(0, int(req.query.skip, 'skip', { min: 0, fallback: 0 })) })));

// ── Audience ────────────────────────────────────────────────────────────────
export const audienceStatsH = h('[mkt/aud/stats]', async (req, res) => ok(res, await audience.audienceStats(ws(req))));
export const listSegments = h('[mkt/seg/list]', async (req, res) => { await audience.refreshStaleSegments(ws(req)); const f: Record<string, any> = { workspaceId: ws(req), isDeleted: false }; if (typeof req.query.q === 'string' && req.query.q.trim()) f.nameKey = new RegExp(escapeRegex(req.query.q.trim().toLowerCase().slice(0, 80))); ok(res, (await MarketingSegment.find(f).sort({ updatedAt: -1 }).limit(200)).map(audience.publicSegment)); });
export const createSegment = h('[mkt/seg/create]', async (req, res) => created(res, audience.publicSegment(await audience.saveSegment(auditCtx(req), null, req.body))));
export const getSegment = h('[mkt/seg/get]', async (req, res) => { const s = await MarketingSegment.findOne({ _id: P(req), workspaceId: ws(req), isDeleted: false }); if (!s) return notFound('Segment'); ok(res, audience.publicSegment(s)); });
export const updateSegment = h('[mkt/seg/update]', async (req, res) => ok(res, audience.publicSegment(await audience.saveSegment(auditCtx(req), P(req), req.body))));
export const deleteSegmentH = h('[mkt/seg/delete]', async (req, res) => { await audience.deleteSegment(auditCtx(req), P(req)); ok(res, { deleted: true }); });
export const previewSegmentH = h('[mkt/seg/preview]', async (req, res) => {
  let def: any = req.body;
  if (P(req)) { const s = await MarketingSegment.findOne({ _id: P(req), workspaceId: ws(req), isDeleted: false }); if (!s) return notFound('Segment'); def = { type: s.type, filter: s.filter, contactIds: s.contactIds.map(String) }; }
  if (!isObject(def)) return fail('VALIDATION_ERROR', 'Send the segment to preview.');
  ok(res, await audience.previewSegment(ws(req), { type: oneOf(def.type, ['static', 'dynamic'] as const, 'type', 'dynamic'), filter: def.filter, contactIds: def.contactIds }));
});
export const listContacts = h('[mkt/contacts]', async (req, res) => {
  const limit = parseLimit(req.query.limit);
  const f: Record<string, any> = { workspaceId: ws(req), status: req.query.status === 'archived' ? 'archived' : 'active', ...afterCursor(req.query.cursor, 'createdAt') };
  if (typeof req.query.q === 'string' && req.query.q.trim()) { const re = new RegExp(escapeRegex(req.query.q.trim().slice(0, 80)), 'i'); f.$and = [{ $or: [{ name: re }, { email: re }, { tags: re }] }]; }
  const rows = await MarketingContact.find(f).sort({ createdAt: -1, _id: -1 }).limit(limit + 1);
  const page = pageOf(rows as any[], limit, 'createdAt');
  const consent = await audience.consentFor(ws(req), (page.items as any[]).map((c) => c.phoneKey).filter(Boolean));
  ok(res, (page.items as any[]).map((c) => audience.publicContact(c, c.phoneKey ? consent.get(c.phoneKey) : null)), { nextCursor: page.nextCursor });
});
export const createContact = h('[mkt/contact/create]', async (req, res) => { const r = await audience.upsertContact(auditCtx(req), body(req) as any); (r.created ? created : ok)(res, audience.publicContact(r.contact), { created: r.created }); });
export const updateContact = h('[mkt/contact/update]', async (req, res) => {
  const c = await MarketingContact.findOne({ _id: P(req), workspaceId: ws(req) }); if (!c) return notFound('Contact');
  const b = body(req); if (b.name !== undefined) c.name = str(b.name, 'name', { max: 200 });
  if (b.tags !== undefined) c.tags = [...new Set((Array.isArray(b.tags) ? b.tags : []).map((t: any) => String(t).trim().slice(0, 50)).filter(Boolean))].slice(0, 50) as string[];
  if (b.status !== undefined) c.status = oneOf(b.status, ['active', 'archived'] as const, 'status');
  await c.save(); ok(res, audience.publicContact(c));
});
export const setConsent = h('[mkt/contact/consent]', async (req, res) => {
  const c = await MarketingContact.findOne({ _id: P(req), workspaceId: ws(req) }); if (!c) return notFound('Contact'); if (!c.phoneKey) return fail('VALIDATION_ERROR', 'This contact has no phone number.');
  const b = body(req); const r = await audience.recordConsent(auditCtx(req), ws(req), { phoneKey: c.phoneKey, status: oneOf(b.status, ['opted_in', 'opted_out'] as const, 'status'), scope: oneOf(b.scope ?? 'marketing', ['marketing', 'utility', 'all'] as const, 'scope'), source: 'manual', evidenceRef: typeof b.evidenceRef === 'string' ? b.evidenceRef.slice(0, 300) : null, contactId: String(c._id) });
  ok(res, audience.publicContact(c, r.consent), { changed: r.changed });
});
export const importContactsH = h('[mkt/import]', async (req, res) => ok(res, await audience.importContacts(auditCtx(req), req.body)));
export const getImport = h('[mkt/import/get]', async (req, res) => { const i = await MarketingImport.findOne({ _id: P(req), workspaceId: ws(req) }).lean(); if (!i) return notFound('Import'); ok(res, { id: String((i as any)._id), status: (i as any).status, counts: (i as any).counts, errors: (i as any).rowErrors, createdAt: (i as any).createdAt, completedAt: (i as any).completedAt }); });
export const syncLeadsH = h('[mkt/sync-leads]', async (req, res) => ok(res, await audience.syncFromLeads(auditCtx(req), { afterId: req.body?.afterId })));
export const exportContacts = h('[mkt/contacts/export]', async (req, res) => { const e = await audience.exportContactsCsv(auditCtx(req)); csv(res, 'marketing-contacts.csv', e.header, e.rows); });

// ── Campaigns ───────────────────────────────────────────────────────────────
export const listCampaignsH = h('[mkt/campaigns]', async (req, res) => ok(res, await campaigns.listCampaigns(ws(req), { status: req.query.status as string, q: req.query.q as string, limit: parseLimit(req.query.limit, 50) })));
export const createCampaignH = h('[mkt/campaign/create]', async (req, res) => created(res, campaigns.publicCampaign(await campaigns.saveCampaign(auditCtx(req), null, req.body))));
export const getCampaign = h('[mkt/campaign/get]', async (req, res) => { const c = await campaigns.loadCampaign(ws(req), P(req)); ok(res, { ...campaigns.publicCampaign(c), performance: await analytics.campaignAnalytics(ws(req), String(c._id)) }); });
export const updateCampaignH = h('[mkt/campaign/update]', async (req, res) => ok(res, campaigns.publicCampaign(await campaigns.saveCampaign(auditCtx(req), P(req), req.body))));
export const deleteCampaignH = h('[mkt/campaign/delete]', async (req, res) => { await campaigns.deleteCampaign(auditCtx(req), P(req)); ok(res, { deleted: true }); });
export const duplicateCampaignH = h('[mkt/campaign/dup]', async (req, res) => created(res, campaigns.publicCampaign(await campaigns.duplicateCampaign(auditCtx(req), P(req)))));
export const trackedLink = h('[mkt/utm]', async (req, res) => ok(res, await campaigns.buildTrackedLink(ws(req), req.body)));

// ── Automation ──────────────────────────────────────────────────────────────
export const automationCatalog = h('[mkt/auto/catalog]', async (_req, res) => ok(res, auto.triggerCatalog()));
export const listAutomations = h('[mkt/auto/list]', async (req, res) => { const MA = (await import('../models/MarketingAutomation')).default; ok(res, (await MA.find({ workspaceId: ws(req), isDeleted: false }).sort({ updatedAt: -1 }).limit(200)).map(auto.publicAutomation), { globalPause: (await getSettings(ws(req))).automation.globalPause }); });
export const createAutomation = h('[mkt/auto/create]', async (req, res) => created(res, auto.publicAutomation(await auto.saveAutomation(auditCtx(req), null, req.body))));
export const getAutomation = h('[mkt/auto/get]', async (req, res) => ok(res, auto.publicAutomation(await auto.loadAutomation(ws(req), P(req)))));
export const updateAutomation = h('[mkt/auto/update]', async (req, res) => ok(res, auto.publicAutomation(await auto.saveAutomation(auditCtx(req), P(req), req.body))));
export const deleteAutomationH = h('[mkt/auto/delete]', async (req, res) => { await auto.deleteAutomation(auditCtx(req), P(req)); ok(res, { deleted: true }); });
export const testAutomationH = h('[mkt/auto/test]', async (req, res) => ok(res, await auto.testAutomation(auditCtx(req), P(req), body(req))));
export const publishAutomationH = h('[mkt/auto/publish]', async (req, res) => ok(res, auto.publicAutomation(await auto.publishAutomation(auditCtx(req), P(req)))));
export const pauseAutomationH = h('[mkt/auto/pause]', async (req, res) => ok(res, auto.publicAutomation(await auto.setAutomationState(auditCtx(req), P(req), 'paused'))));
export const resumeAutomationH = h('[mkt/auto/resume]', async (req, res) => ok(res, auto.publicAutomation(await auto.setAutomationState(auditCtx(req), P(req), 'resume'))));
export const automationRuns = h('[mkt/auto/runs]', async (req, res) => {
  await auto.loadAutomation(ws(req), P(req)); const MR = (await import('../models/MarketingAutomationRun')).default; const limit = parseLimit(req.query.limit);
  // Searchable history: ?status= (exact) and ?q= (matches the skip reason, error code or a step note). Strings only, regex-escaped.
  const f: Record<string, any> = { workspaceId: ws(req), automationId: P(req), ...afterCursor(req.query.cursor, 'createdAt') };
  if (typeof req.query.status === 'string' && ['queued', 'running', 'succeeded', 'failed', 'skipped', 'dry_run'].includes(req.query.status)) f.status = req.query.status;
  if (typeof req.query.q === 'string' && req.query.q.trim()) { const rx = new RegExp(escapeRegex(req.query.q.trim().slice(0, 60)), 'i'); f.$and = [{ $or: [{ skipReason: rx }, { errorCode: rx }, { 'steps.note': rx }] }]; }
  const rows = await MR.find(f).sort({ createdAt: -1, _id: -1 }).limit(limit + 1);
  const page = pageOf(rows as any[], limit, 'createdAt'); ok(res, (page.items as any[]).map(auto.publicRun), { nextCursor: page.nextCursor });
});

// ── AI ──────────────────────────────────────────────────────────────────────
const gen = (task: string) => h(`[mkt/ai/${task}]`, async (req, res) => ok(res, await ai.generate(auditCtx(req), { ...body(req), task })));
export const aiCaption = gen('caption'); export const aiRepurpose = gen('repurpose'); export const aiIdeas = gen('ideas');
export const aiGenerate = h('[mkt/ai/generate]', async (req, res) => ok(res, await ai.generate(auditCtx(req), body(req) as any)));
export const aiSuggestReply = h('[mkt/ai/reply]', async (req, res) => ok(res, await ai.suggestReply(auditCtx(req), str(req.body?.conversationId, 'conversationId'), { platform: req.body?.platform })));
export const aiSummarize = h('[mkt/ai/summary]', async (req, res) => ok(res, await ai.summarizePerformance(auditCtx(req), range(req))));
export const aiUsage = h('[mkt/ai/usage]', async (req, res) => ok(res, await ai.usageState(ws(req))));
export const aiHistory = h('[mkt/ai/history]', async (req, res) => ok(res, await ai.history(ws(req), actorOf(req).id)));

// ── Analytics ───────────────────────────────────────────────────────────────
export const analyticsSummary = h('[mkt/analytics]', async (req, res) => ok(res, await analytics.accountSummary(ws(req), range(req), ids(req.query.connectionIds))));
export const analyticsPost = h('[mkt/analytics/post]', async (req, res) => { const r = await analytics.postAnalytics(ws(req), P(req)); if (!r) return notFound('Post'); ok(res, r); });
export const analyticsCampaign = h('[mkt/analytics/campaign]', async (req, res) => { await campaigns.loadCampaign(ws(req), P(req)); ok(res, await analytics.campaignAnalytics(ws(req), P(req))); });
export const analyticsExport = h('[mkt/analytics/export]', async (req, res) => { const e = await analytics.exportAnalyticsCsv(ws(req), range(req), ids(req.query.connectionIds)); await (await import('../services/marketing/auditService')).recordAudit(auditCtx(req), 'analytics.exported', 'analytics', null, { rows: e.rows.length }); csv(res, 'marketing-analytics.csv', e.header, e.rows); });

// ── Settings & audit ────────────────────────────────────────────────────────
export const getSettingsH = h('[mkt/settings]', async (req, res) => ok(res, publicSettings(await getSettings(ws(req)))));
export const patchSettings = h('[mkt/settings/patch]', async (req, res) => { const s = await updateSettings(ws(req), req.body, actorOf(req).id, version(req) ?? (typeof req.body?.version === 'number' ? req.body.version : undefined)); await (await import('../services/marketing/auditService')).recordAudit(auditCtx(req), 'settings.updated', 'settings', s._id, redactMeta(req.body) as any); ok(res, publicSettings(s)); });
export const listAudit = h('[mkt/audit]', async (req, res) => {
  const limit = parseLimit(req.query.limit); const f: Record<string, any> = { workspaceId: ws(req), ...afterCursor(req.query.cursor, 'createdAt') };
  if (typeof req.query.action === 'string' && req.query.action) f.action = new RegExp(`^${escapeRegex(req.query.action.slice(0, 40))}`);
  if (typeof req.query.resourceType === 'string' && req.query.resourceType) f.resourceType = req.query.resourceType;
  const rows = await MarketingAuditEvent.find(f).sort({ createdAt: -1, _id: -1 }).limit(limit + 1); const page = pageOf(rows as any[], limit, 'createdAt');
  ok(res, (page.items as any[]).map((e) => ({ id: String(e._id), action: e.action, resourceType: e.resourceType, resourceId: e.resourceId, actor: e.actorName || 'System', requestId: e.requestId, metadata: e.metadata, at: e.createdAt })), { nextCursor: page.nextCursor });
});
export const webhookEvents = h('[mkt/webhooks/health]', async (req, res) => ok(res, await webhookHealth(ws(req))));
export const replayWebhook = h('[mkt/webhooks/replay]', async (req, res) => { if (!(await replayWebhookEvent(ws(req), P(req)))) return notFound('Event'); await recordAudit(auditCtx(req), 'webhook.replayed', 'webhook_event', P(req), {}); ok(res, { requeued: true }); });

// ── Public webhooks (raw body, signature-verified, no auth) ─────────────────
export const webhookVerify: RequestHandler = (req, res) => { const c = handleVerification(req.query as any); if (c === null) { res.status(403).send('Forbidden'); return; } res.status(200).type('text/plain').send(c); };
export const webhookReceive: RequestHandler = async (req, res) => {
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    const r = await ingestMetaWebhook(raw, req.headers['x-hub-signature-256'] as string | undefined);
    res.status(200).json({ received: r.received });
  } catch (e) {
    if (e instanceof MarketingError && e.code === 'WEBHOOK_SIGNATURE_INVALID') { res.status(401).json({ error: 'invalid signature' }); return; }
    if (e instanceof MarketingError) { res.status(400).json({ error: e.message }); return; }
    console.error('[mkt/webhook] ingest failed', (e as any)?.message); res.status(500).json({ error: 'try again' }); // 5xx makes the provider re-deliver
  }
};
export { hasModulePermission, PROVIDER_LABEL, effectiveCapabilities, bool };


// ── Gap closure: attempts, safe retry, refresh, a person's data, metrics ────
export const listAttemptsH = h('[mkt/post/attempts]', async (req, res) => ok(res, await pub.listAttempts(ws(req), P(req))));
export const refreshSegmentH = h('[mkt/seg/refresh]', async (req, res) => ok(res, audience.publicSegment(await audience.refreshSegment(auditCtx(req), P(req)))));
export const retryMessageH = h('[mkt/reply/retry]', async (req, res) => created(res, await inbox.retryMessage(auditCtx(req), P(req), P(req, 'messageId'))));
export const exportContactData = h('[mkt/contact/export-data]', async (req, res) => { const d = await audience.exportSubjectData(auditCtx(req), P(req)); res.setHeader('Content-Disposition', `attachment; filename="contact-data-${P(req)}.json"`); ok(res, d); });
export const eraseContactH = h('[mkt/contact/erase]', async (req, res) => {
  if (body(req).confirm !== true) return fail('VALIDATION_ERROR', 'Erasing a person is permanent. Send { "confirm": true } to proceed.', { field: 'confirm' });
  ok(res, await audience.eraseContact(auditCtx(req), P(req)));
});
export const opsMetricsH = h('[mkt/ops/metrics]', async (req, res) => ok(res, await ops.workspaceMetrics(ws(req))));
