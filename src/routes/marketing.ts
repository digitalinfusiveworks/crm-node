import { Router } from 'express';
import { requireWorkspaceUser, requirePermission } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { requestId } from '../services/marketing/http';
import { idempotent } from '../services/marketing/idempotency';
import * as c from '../controllers/marketing';

/**
 * Marketing module — /api/v1/marketing/*  (generated from one table so every endpoint has a permission
 * check, a rate limit, an idempotency rule and a Swagger entry; edit the table, not this file by hand).
 *
 * Tenancy: the workspace comes ONLY from the verified token (requireWorkspaceUser). No route accepts a workspace id.
 * Permissions: module keys are seeded in config/marketing.ts (MARKETING_MODULE_SEEDS). Owner and Admin-level members pass.
 * Errors:      { error: { code, message, requestId, details } }   Success: { data, meta: { requestId, nextCursor } }
 */
const router = Router();
router.use(requestId);
router.use(requireWorkspaceUser);

const perUser = (windowMs: number, max: number, code: string, message: string) => rateLimit({ windowMs, max, code, message, key: (req) => `mkt:${code}:${(req as any).workspaceId}:${(req as any).userId}` });
/** Limits are configurable per deployment (MARKETING_RL_*). An unset or invalid value falls back to the safe default. */
const envInt = (name: string, fallback: number): number => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback; };
const RL = { general: envInt('MARKETING_RL_GENERAL', 600), ai: envInt('MARKETING_RL_AI', 20), send: envInt('MARKETING_RL_SEND', 60), test: envInt('MARKETING_RL_TEST', 10), oauth: envInt('MARKETING_RL_OAUTH', 30), import: envInt('MARKETING_RL_IMPORT', 20), export: envInt('MARKETING_RL_EXPORT', 10) };
const L = {
  general: perUser(60_000, RL.general, 'RATE_LIMITED', 'Too many requests. Slow down a little.'),
  ai: perUser(60_000, RL.ai, 'RATE_LIMITED', 'Too many AI requests. Try again in a minute.'),
  send: perUser(60_000, RL.send, 'RATE_LIMITED', 'You are sending replies very quickly. Try again in a moment.'),
  test: perUser(3_600_000, RL.test, 'RATE_LIMITED', `Test sends are limited to ${RL.test} per hour.`),
  oauth: perUser(10 * 60_000, RL.oauth, 'RATE_LIMITED', 'Too many connection attempts. Try again in a few minutes.'),
  import: perUser(3_600_000, RL.import, 'RATE_LIMITED', 'Import limit reached for this hour.'),
  export: perUser(3_600_000, RL.export, 'RATE_LIMITED', 'Export limit reached for this hour.'),
};
router.use(L.general);

/**
 * @swagger
 * tags:
 *   name: Marketing
 *   description: >
 *     Social publishing, unified inbox, WhatsApp campaigns, audiences, automation, AI Studio and analytics.
 *     Provider capabilities are discovered per connected account; unsupported actions return UNSUPPORTED_CAPABILITY.
 */


/**
 * @swagger
 * /api/v1/marketing/overview:
 *   get:
 *     summary: "Dashboard KPIs, channel summary, attention items, upcoming content (no fabricated numbers: missing data is null with a reason)"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/overview', requirePermission('marketing', 'read'), c.getOverview);

/**
 * @swagger
 * /api/v1/marketing/overview/timeseries:
 *   get:
 *     summary: "Chart data for one metric over a date range (one line per provider; incomparable metrics are never summed)"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/overview/timeseries', requirePermission('marketing', 'read'), c.getTimeseries);

/**
 * @swagger
 * /api/v1/marketing/capabilities:
 *   get:
 *     summary: "Effective capabilities across connected accounts, feature flags and limits — the UI hides or disables what is not supported"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/capabilities', requirePermission('marketing', 'read'), c.getCapabilities);

/**
 * @swagger
 * /api/v1/marketing/analytics/summary:
 *   get:
 *     summary: "Per-account performance with source field, definitions and freshness"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/analytics/summary', requirePermission('marketing', 'read'), c.analyticsSummary);

/**
 * @swagger
 * /api/v1/marketing/analytics/export:
 *   get:
 *     summary: "CSV export of synced metrics (audited)"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/analytics/export', L.export, requirePermission('marketing', 'update'), c.analyticsExport);

/**
 * @swagger
 * /api/v1/marketing/analytics/posts/{id}:
 *   get:
 *     summary: "Post analytics"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/analytics/posts/:id', requirePermission('marketing', 'read'), c.analyticsPost);

/**
 * @swagger
 * /api/v1/marketing/analytics/campaigns/{id}:
 *   get:
 *     summary: "Campaign analytics: posts, WhatsApp, attributed leads"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/analytics/campaigns/:id', requirePermission('marketing', 'read'), c.analyticsCampaign);

/**
 * @swagger
 * /api/v1/marketing/connections:
 *   get:
 *     summary: "List connected social/WhatsApp accounts (never returns tokens)"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/connections', requirePermission('marketing', 'read'), c.listConnectionsH);

/**
 * @swagger
 * /api/v1/marketing/integrations:
 *   get:
 *     summary: "Provider directory (what is available, why not, prerequisites) plus connected accounts"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/integrations', requirePermission('marketing', 'read'), c.getIntegrations);

/**
 * @swagger
 * /api/v1/marketing/integrations/health:
 *   get:
 *     summary: "Connection, token, webhook and queue health"
 *     description: "Permission: marketingSettings:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/integrations/health', requirePermission('marketingSettings', 'read'), c.integrationHealth);

/**
 * @swagger
 * /api/v1/marketing/connections/{provider}/oauth/start:
 *   post:
 *     summary: "Start provider OAuth (or create a sandbox account). Returns the authorization URL"
 *     description: "Permission: marketingSettings:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/connections/:provider/oauth/start', L.oauth, requirePermission('marketingSettings', 'write'), c.startOAuth);

/**
 * @swagger
 * /api/v1/marketing/connections/{id}/reconnect:
 *   post:
 *     summary: "Begin re-authorization for a connection"
 *     description: "Permission: marketingSettings:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/connections/:id/reconnect', L.oauth, requirePermission('marketingSettings', 'update'), c.reconnect);

/**
 * @swagger
 * /api/v1/marketing/connections/{id}:
 *   delete:
 *     summary: "Disconnect after confirmation (cancels queued posts, pauses dependent workflows)"
 *     description: "Permission: marketingSettings:delete."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.delete('/connections/:id', requirePermission('marketingSettings', 'delete'), c.disconnectH);

/**
 * @swagger
 * /api/v1/marketing/posts:
 *   get:
 *     summary: "List/search/filter posts (cursor paginated)"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/posts', requirePermission('marketing', 'read'), c.listPosts);

/**
 * @swagger
 * /api/v1/marketing/posts:
 *   post:
 *     summary: "Create a draft"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts', requirePermission('marketing', 'write'), c.createPostH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}:
 *   get:
 *     summary: "Read a post with per-channel state and history"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/posts/:id', requirePermission('marketing', 'read'), c.getPost);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}:
 *   patch:
 *     summary: "Update a draft or reschedule (If-Match: <version> for optimistic locking)"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/posts/:id', requirePermission('marketing', 'update'), c.updatePostH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}:
 *   delete:
 *     summary: "Delete a draft or cancelled post"
 *     description: "Permission: marketing:delete."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.delete('/posts/:id', requirePermission('marketing', 'delete'), c.deletePostH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/validate:
 *   post:
 *     summary: "Validate against each channel’s real capabilities and limits"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/validate', requirePermission('marketing', 'read'), c.validatePostH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/approval-request:
 *   post:
 *     summary: "Submit for approval"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/approval-request', requirePermission('marketing', 'update'), c.requestApprovalH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/approve:
 *   post:
 *     summary: "Approve a post (a different person than the requester, unless owner/Admin)"
 *     description: "Permission: marketingApprovals:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/approve', requirePermission('marketingApprovals', 'update'), c.approveH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/reject:
 *   post:
 *     summary: "Send a post back with a reason"
 *     description: "Permission: marketingApprovals:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/reject', requirePermission('marketingApprovals', 'update'), c.rejectH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/schedule:
 *   post:
 *     summary: "Schedule a post (Idempotency-Key required)"
 *     description: "Permission: marketing:update. Idempotency-Key header required."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/schedule', requirePermission('marketing', 'update'), idempotent(true), c.scheduleH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/publish:
 *   post:
 *     summary: "Queue immediate publication (Idempotency-Key required)"
 *     description: "Permission: marketing:update. Idempotency-Key header required."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/publish', requirePermission('marketing', 'update'), idempotent(true), c.publishNowH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/cancel:
 *   post:
 *     summary: "Cancel before the platform has been asked to publish"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/cancel', requirePermission('marketing', 'update'), c.cancelH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/restore:
 *   post:
 *     summary: "Restore a cancelled post as a draft"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/restore', requirePermission('marketing', 'update'), c.restoreH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/duplicate:
 *   post:
 *     summary: "Duplicate a post as a new draft"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/duplicate', requirePermission('marketing', 'write'), c.duplicateH);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/targets/{targetId}/retry:
 *   post:
 *     summary: "Retry one failed channel (Idempotency-Key required)"
 *     description: "Permission: marketing:update. Idempotency-Key header required."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/posts/:id/targets/:targetId/retry', requirePermission('marketing', 'update'), idempotent(true), c.retryTargetH);

/**
 * @swagger
 * /api/v1/marketing/publishing-jobs/{id}/resolve:
 *   post:
 *     summary: "Decide an uncertain publish: retry, mark published, or dismiss"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/publishing-jobs/:id/resolve', requirePermission('marketing', 'update'), c.resolveJobH);

/**
 * @swagger
 * /api/v1/marketing/calendar:
 *   get:
 *     summary: "Posts scheduled in a date range"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/calendar', requirePermission('marketing', 'read'), c.getCalendar);

/**
 * @swagger
 * /api/v1/marketing/publishing-queue:
 *   get:
 *     summary: "Queue with per-status counts, attempts and next action"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/publishing-queue', requirePermission('marketing', 'read'), c.getQueue);

/**
 * @swagger
 * /api/v1/marketing/media/upload-url:
 *   post:
 *     summary: "Request a signed upload URL for a validated media file"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/media/upload-url', requirePermission('marketing', 'write'), c.mediaUploadUrl);

/**
 * @swagger
 * /api/v1/marketing/media/complete:
 *   post:
 *     summary: "Verify an upload (magic bytes, size) and create the media record"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/media/complete', requirePermission('marketing', 'write'), c.mediaComplete);

/**
 * @swagger
 * /api/v1/marketing/media:
 *   get:
 *     summary: "Media library"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/media', requirePermission('marketing', 'read'), c.listMediaH);

/**
 * @swagger
 * /api/v1/marketing/media/{id}:
 *   delete:
 *     summary: "Delete media not used by pending posts"
 *     description: "Permission: marketing:delete."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.delete('/media/:id', requirePermission('marketing', 'delete'), c.deleteMediaH);

/**
 * @swagger
 * /api/v1/marketing/conversations:
 *   get:
 *     summary: "Inbox conversation list (filters: status, account, assignee, unread, search)"
 *     description: "Permission: marketingInbox:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/conversations', requirePermission('marketingInbox', 'read'), c.listConversationsH);

/**
 * @swagger
 * /api/v1/marketing/conversations/{id}:
 *   get:
 *     summary: "Conversation detail with reply capability and window state"
 *     description: "Permission: marketingInbox:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/conversations/:id', requirePermission('marketingInbox', 'read'), c.getConversationH);

/**
 * @swagger
 * /api/v1/marketing/conversations/{id}/messages:
 *   get:
 *     summary: "Paginated messages"
 *     description: "Permission: marketingInbox:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/conversations/:id/messages', requirePermission('marketingInbox', 'read'), c.listMessagesH);

/**
 * @swagger
 * /api/v1/marketing/conversations/{id}/replies:
 *   post:
 *     summary: "Send a supported reply (Idempotency-Key required; refused outside the 24h window)"
 *     description: "Permission: marketingInbox:write. Idempotency-Key header required."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/conversations/:id/replies', L.send, requirePermission('marketingInbox', 'write'), idempotent(true), c.sendReplyH);

/**
 * @swagger
 * /api/v1/marketing/conversations/{id}:
 *   patch:
 *     summary: "Assign, change status, set labels"
 *     description: "Permission: marketingInbox:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/conversations/:id', requirePermission('marketingInbox', 'update'), c.updateConversationH);

/**
 * @swagger
 * /api/v1/marketing/conversations/{id}/notes:
 *   post:
 *     summary: "Add an internal note (never sent to the customer)"
 *     description: "Permission: marketingInbox:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/conversations/:id/notes', requirePermission('marketingInbox', 'write'), c.addNoteH);

/**
 * @swagger
 * /api/v1/marketing/conversations/{id}/read:
 *   post:
 *     summary: "Mark as read"
 *     description: "Permission: marketingInbox:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/conversations/:id/read', requirePermission('marketingInbox', 'read'), c.markReadH);

/**
 * @swagger
 * /api/v1/marketing/conversations/{id}/lead:
 *   post:
 *     summary: "Create (or link) a CRM lead with attribution"
 *     description: "Permission: marketingInbox:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/conversations/:id/lead', requirePermission('marketingInbox', 'write'), c.createLeadH);

/**
 * @swagger
 * /api/v1/marketing/comments:
 *   get:
 *     summary: "Comment feed"
 *     description: "Permission: marketingInbox:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/comments', requirePermission('marketingInbox', 'read'), c.listCommentsH);

/**
 * @swagger
 * /api/v1/marketing/comments/{id}:
 *   patch:
 *     summary: "Internal status, tags, sentiment, assignment"
 *     description: "Permission: marketingInbox:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/comments/:id', requirePermission('marketingInbox', 'update'), c.updateCommentH);

/**
 * @swagger
 * /api/v1/marketing/comments/{id}/replies:
 *   post:
 *     summary: "Reply to a comment where supported (Idempotency-Key required)"
 *     description: "Permission: marketingInbox:write. Idempotency-Key header required."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/comments/:id/replies', L.send, requirePermission('marketingInbox', 'write'), idempotent(true), c.replyCommentH);

/**
 * @swagger
 * /api/v1/marketing/comments/{id}/moderation:
 *   post:
 *     summary: "Hide or unhide a comment where supported"
 *     description: "Permission: marketingInbox:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/comments/:id/moderation', requirePermission('marketingInbox', 'update'), c.moderateCommentH);

/**
 * @swagger
 * /api/v1/marketing/saved-replies:
 *   get:
 *     summary: "Saved reply snippets"
 *     description: "Permission: marketingInbox:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/saved-replies', requirePermission('marketingInbox', 'read'), c.savedReplies);

/**
 * @swagger
 * /api/v1/marketing/sandbox/simulate-inbound:
 *   post:
 *     summary: "DEV/QA: simulate a customer message or comment on a sandbox account"
 *     description: "Permission: marketingInbox:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/sandbox/simulate-inbound', requirePermission('marketingInbox', 'write'), c.simulateInbound);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/templates:
 *   get:
 *     summary: "Templates available to the connected WhatsApp account"
 *     description: "Permission: marketingWhatsapp:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/whatsapp/templates', requirePermission('marketingWhatsapp', 'read'), c.listTemplates);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/templates/sync:
 *   post:
 *     summary: "Sync template list and approval status from WhatsApp"
 *     description: "Permission: marketingWhatsapp:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/whatsapp/templates/sync', L.oauth, requirePermission('marketingWhatsapp', 'update'), c.syncTemplatesH);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/test-send:
 *   post:
 *     summary: "Send a test message (requires the recipient’s recorded opt-in)"
 *     description: "Permission: marketingWhatsapp:write. Idempotency-Key header required."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/whatsapp/test-send', L.test, requirePermission('marketingWhatsapp', 'write'), idempotent(true), c.testSendH);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns:
 *   get:
 *     summary: "WhatsApp campaigns with 30-day stats"
 *     description: "Permission: marketingWhatsapp:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/whatsapp/campaigns', requirePermission('marketingWhatsapp', 'read'), c.listWaCampaigns);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns:
 *   post:
 *     summary: "Create a WhatsApp campaign draft"
 *     description: "Permission: marketingWhatsapp:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/whatsapp/campaigns', requirePermission('marketingWhatsapp', 'write'), c.createWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}:
 *   get:
 *     summary: "Read a campaign"
 *     description: "Permission: marketingWhatsapp:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/whatsapp/campaigns/:id', requirePermission('marketingWhatsapp', 'read'), c.getWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}:
 *   patch:
 *     summary: "Edit a draft/validated campaign (resets validation)"
 *     description: "Permission: marketingWhatsapp:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/whatsapp/campaigns/:id', requirePermission('marketingWhatsapp', 'update'), c.updateWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}:
 *   delete:
 *     summary: "Delete an unsent campaign"
 *     description: "Permission: marketingWhatsapp:delete."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.delete('/whatsapp/campaigns/:id', requirePermission('marketingWhatsapp', 'delete'), c.deleteWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}/validate:
 *   post:
 *     summary: "Resolve the audience, apply consent/opt-out/frequency rules, report exclusions by reason"
 *     description: "Permission: marketingWhatsapp:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/whatsapp/campaigns/:id/validate', requirePermission('marketingWhatsapp', 'update'), c.validateWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}/schedule:
 *   post:
 *     summary: "Schedule or send now (refused if the audience changed since validation)"
 *     description: "Permission: marketingWhatsapp:update. Idempotency-Key header required."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/whatsapp/campaigns/:id/schedule', requirePermission('marketingWhatsapp', 'update'), idempotent(true), c.scheduleWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}/pause:
 *   post:
 *     summary: "Pause sending"
 *     description: "Permission: marketingWhatsapp:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/whatsapp/campaigns/:id/pause', requirePermission('marketingWhatsapp', 'update'), c.pauseWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}/resume:
 *   post:
 *     summary: "Resume sending"
 *     description: "Permission: marketingWhatsapp:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/whatsapp/campaigns/:id/resume', requirePermission('marketingWhatsapp', 'update'), c.resumeWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}/cancel:
 *   post:
 *     summary: "Cancel unsent recipients (what was sent cannot be recalled)"
 *     description: "Permission: marketingWhatsapp:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/whatsapp/campaigns/:id/cancel', requirePermission('marketingWhatsapp', 'update'), c.cancelWaCampaign);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}/report:
 *   get:
 *     summary: "Delivery/read/failure report with definitions"
 *     description: "Permission: marketingWhatsapp:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/whatsapp/campaigns/:id/report', requirePermission('marketingWhatsapp', 'read'), c.waReport);

/**
 * @swagger
 * /api/v1/marketing/whatsapp/campaigns/{id}/recipients:
 *   get:
 *     summary: "Recipient-level audit records (numbers masked)"
 *     description: "Permission: marketingWhatsapp:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/whatsapp/campaigns/:id/recipients', requirePermission('marketingWhatsapp', 'read'), c.waRecipients);

/**
 * @swagger
 * /api/v1/marketing/audiences/stats:
 *   get:
 *     summary: "Contact, eligibility and suppression totals"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/audiences/stats', requirePermission('marketing', 'read'), c.audienceStatsH);

/**
 * @swagger
 * /api/v1/marketing/audiences:
 *   get:
 *     summary: "List segments"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/audiences', requirePermission('marketing', 'read'), c.listSegments);

/**
 * @swagger
 * /api/v1/marketing/audiences:
 *   post:
 *     summary: "Create a static or dynamic segment"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/audiences', requirePermission('marketing', 'write'), c.createSegment);

/**
 * @swagger
 * /api/v1/marketing/audiences/preview:
 *   post:
 *     summary: "Preview membership of an unsaved segment"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/audiences/preview', requirePermission('marketing', 'read'), c.previewSegmentH);

/**
 * @swagger
 * /api/v1/marketing/audiences/imports:
 *   post:
 *     summary: "Import contacts (dryRun:true previews; consent only recorded with an attestation)"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/audiences/imports', L.import, requirePermission('marketing', 'write'), c.importContactsH);

/**
 * @swagger
 * /api/v1/marketing/audiences/imports/{id}:
 *   get:
 *     summary: "Import progress and row errors"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/audiences/imports/:id', requirePermission('marketing', 'read'), c.getImport);

/**
 * @swagger
 * /api/v1/marketing/audiences/sync-leads:
 *   post:
 *     summary: "Link CRM leads as marketing contacts (records no consent)"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/audiences/sync-leads', L.import, requirePermission('marketing', 'write'), c.syncLeadsH);

/**
 * @swagger
 * /api/v1/marketing/audiences/{id}:
 *   get:
 *     summary: "Read a segment"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/audiences/:id', requirePermission('marketing', 'read'), c.getSegment);

/**
 * @swagger
 * /api/v1/marketing/audiences/{id}:
 *   patch:
 *     summary: "Update a segment"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/audiences/:id', requirePermission('marketing', 'update'), c.updateSegment);

/**
 * @swagger
 * /api/v1/marketing/audiences/{id}:
 *   delete:
 *     summary: "Delete a segment not used by active campaigns"
 *     description: "Permission: marketing:delete."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.delete('/audiences/:id', requirePermission('marketing', 'delete'), c.deleteSegmentH);

/**
 * @swagger
 * /api/v1/marketing/audiences/{id}/preview:
 *   post:
 *     summary: "Preview membership of a saved segment"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/audiences/:id/preview', requirePermission('marketing', 'read'), c.previewSegmentH);

/**
 * @swagger
 * /api/v1/marketing/contacts:
 *   get:
 *     summary: "Contact list with consent state"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/contacts', requirePermission('marketing', 'read'), c.listContacts);

/**
 * @swagger
 * /api/v1/marketing/contacts:
 *   post:
 *     summary: "Create or merge a contact (duplicate-detected)"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/contacts', requirePermission('marketing', 'write'), c.createContact);

/**
 * @swagger
 * /api/v1/marketing/contacts/export:
 *   get:
 *     summary: "CSV export (audited)"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/contacts/export', L.export, requirePermission('marketing', 'update'), c.exportContacts);

/**
 * @swagger
 * /api/v1/marketing/contacts/{id}:
 *   patch:
 *     summary: "Update name, tags, status"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/contacts/:id', requirePermission('marketing', 'update'), c.updateContact);

/**
 * @swagger
 * /api/v1/marketing/contacts/{id}/consent:
 *   post:
 *     summary: "Record opt-in/out with evidence (an opt-out cannot be reversed without a new explicit opt-in)"
 *     description: "Permission: marketingWhatsapp:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/contacts/:id/consent', requirePermission('marketingWhatsapp', 'update'), c.setConsent);

/**
 * @swagger
 * /api/v1/marketing/campaigns:
 *   get:
 *     summary: "List campaigns with live stats"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/campaigns', requirePermission('marketing', 'read'), c.listCampaignsH);

/**
 * @swagger
 * /api/v1/marketing/campaigns:
 *   post:
 *     summary: "Create a campaign"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/campaigns', requirePermission('marketing', 'write'), c.createCampaignH);

/**
 * @swagger
 * /api/v1/marketing/utm:
 *   post:
 *     summary: "Build a tracked link (keeps existing query and fragment)"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/utm', requirePermission('marketing', 'read'), c.trackedLink);

/**
 * @swagger
 * /api/v1/marketing/campaigns/{id}:
 *   get:
 *     summary: "Campaign detail with performance"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/campaigns/:id', requirePermission('marketing', 'read'), c.getCampaign);

/**
 * @swagger
 * /api/v1/marketing/campaigns/{id}:
 *   patch:
 *     summary: "Update a campaign / change status"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/campaigns/:id', requirePermission('marketing', 'update'), c.updateCampaignH);

/**
 * @swagger
 * /api/v1/marketing/campaigns/{id}:
 *   delete:
 *     summary: "Delete a campaign with no pending posts"
 *     description: "Permission: marketing:delete."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.delete('/campaigns/:id', requirePermission('marketing', 'delete'), c.deleteCampaignH);

/**
 * @swagger
 * /api/v1/marketing/campaigns/{id}/duplicate:
 *   post:
 *     summary: "Duplicate a campaign"
 *     description: "Permission: marketing:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/campaigns/:id/duplicate', requirePermission('marketing', 'write'), c.duplicateCampaignH);

/**
 * @swagger
 * /api/v1/marketing/automations/catalog:
 *   get:
 *     summary: "Supported triggers and actions"
 *     description: "Permission: marketingAutomation:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/automations/catalog', requirePermission('marketingAutomation', 'read'), c.automationCatalog);

/**
 * @swagger
 * /api/v1/marketing/automations:
 *   get:
 *     summary: "List workflows"
 *     description: "Permission: marketingAutomation:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/automations', requirePermission('marketingAutomation', 'read'), c.listAutomations);

/**
 * @swagger
 * /api/v1/marketing/automations:
 *   post:
 *     summary: "Create a workflow draft"
 *     description: "Permission: marketingAutomation:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/automations', requirePermission('marketingAutomation', 'write'), c.createAutomation);

/**
 * @swagger
 * /api/v1/marketing/automations/{id}:
 *   get:
 *     summary: "Read a workflow"
 *     description: "Permission: marketingAutomation:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/automations/:id', requirePermission('marketingAutomation', 'read'), c.getAutomation);

/**
 * @swagger
 * /api/v1/marketing/automations/{id}:
 *   patch:
 *     summary: "Edit the draft (invalidates its dry run)"
 *     description: "Permission: marketingAutomation:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/automations/:id', requirePermission('marketingAutomation', 'update'), c.updateAutomation);

/**
 * @swagger
 * /api/v1/marketing/automations/{id}:
 *   delete:
 *     summary: "Delete a paused/draft workflow"
 *     description: "Permission: marketingAutomation:delete."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.delete('/automations/:id', requirePermission('marketingAutomation', 'delete'), c.deleteAutomationH);

/**
 * @swagger
 * /api/v1/marketing/automations/{id}/test:
 *   post:
 *     summary: "Dry run against a sample — performs nothing"
 *     description: "Permission: marketingAutomation:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/automations/:id/test', requirePermission('marketingAutomation', 'update'), c.testAutomationH);

/**
 * @swagger
 * /api/v1/marketing/automations/{id}/publish:
 *   post:
 *     summary: "Publish (needs a passing dry run of the current draft)"
 *     description: "Permission: marketingAutomation:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/automations/:id/publish', requirePermission('marketingAutomation', 'update'), c.publishAutomationH);

/**
 * @swagger
 * /api/v1/marketing/automations/{id}/pause:
 *   post:
 *     summary: "Pause a live workflow"
 *     description: "Permission: marketingAutomation:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/automations/:id/pause', requirePermission('marketingAutomation', 'update'), c.pauseAutomationH);

/**
 * @swagger
 * /api/v1/marketing/automations/{id}/resume:
 *   post:
 *     summary: "Resume a paused workflow"
 *     description: "Permission: marketingAutomation:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/automations/:id/resume', requirePermission('marketingAutomation', 'update'), c.resumeAutomationH);

/**
 * @swagger
 * /api/v1/marketing/automations/{id}/runs:
 *   get:
 *     summary: "Run history with step results"
 *     description: "Permission: marketingAutomation:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/automations/:id/runs', requirePermission('marketingAutomation', 'read'), c.automationRuns);

/**
 * @swagger
 * /api/v1/marketing/ai/usage:
 *   get:
 *     summary: "Monthly usage and limit"
 *     description: "Permission: marketingAi:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/ai/usage', requirePermission('marketingAi', 'read'), c.aiUsage);

/**
 * @swagger
 * /api/v1/marketing/ai/history:
 *   get:
 *     summary: "Your recent generations (outputs only)"
 *     description: "Permission: marketingAi:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/ai/history', requirePermission('marketingAi', 'read'), c.aiHistory);

/**
 * @swagger
 * /api/v1/marketing/ai/generate:
 *   post:
 *     summary: "Generate with a chosen task"
 *     description: "Permission: marketingAi:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/ai/generate', L.ai, requirePermission('marketingAi', 'write'), c.aiGenerate);

/**
 * @swagger
 * /api/v1/marketing/ai/generate-caption:
 *   post:
 *     summary: "Generate caption variants"
 *     description: "Permission: marketingAi:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/ai/generate-caption', L.ai, requirePermission('marketingAi', 'write'), c.aiCaption);

/**
 * @swagger
 * /api/v1/marketing/ai/repurpose-content:
 *   post:
 *     summary: "Rewrite content for another channel"
 *     description: "Permission: marketingAi:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/ai/repurpose-content', L.ai, requirePermission('marketingAi', 'write'), c.aiRepurpose);

/**
 * @swagger
 * /api/v1/marketing/ai/ideas:
 *   post:
 *     summary: "Content / campaign ideas"
 *     description: "Permission: marketingAi:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/ai/ideas', L.ai, requirePermission('marketingAi', 'write'), c.aiIdeas);

/**
 * @swagger
 * /api/v1/marketing/ai/suggest-reply:
 *   post:
 *     summary: "Draft a reply to a conversation — never sent automatically"
 *     description: "Permission: marketingAi:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/ai/suggest-reply', L.ai, requirePermission('marketingAi', 'write'), c.aiSuggestReply);

/**
 * @swagger
 * /api/v1/marketing/ai/summarize-performance:
 *   post:
 *     summary: "Summarise real performance numbers"
 *     description: "Permission: marketingAi:write."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/ai/summarize-performance', L.ai, requirePermission('marketingAi', 'write'), c.aiSummarize);

/**
 * @swagger
 * /api/v1/marketing/settings:
 *   get:
 *     summary: "Workspace marketing settings"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/settings', requirePermission('marketing', 'read'), c.getSettingsH);

/**
 * @swagger
 * /api/v1/marketing/settings:
 *   patch:
 *     summary: "Update settings (If-Match: <version>); safeguards marked locked cannot be turned off"
 *     description: "Permission: marketingSettings:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.patch('/settings', requirePermission('marketingSettings', 'update'), c.patchSettings);

/**
 * @swagger
 * /api/v1/marketing/audit-events:
 *   get:
 *     summary: "Audit history (append-only)"
 *     description: "Permission: marketingSettings:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/audit-events', requirePermission('marketingSettings', 'read'), c.listAudit);

/**
 * @swagger
 * /api/v1/marketing/webhook-events/health:
 *   get:
 *     summary: "Webhook processing health"
 *     description: "Permission: marketingSettings:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/webhook-events/health', requirePermission('marketingSettings', 'read'), c.webhookEvents);

/**
 * @swagger
 * /api/v1/marketing/webhook-events/{id}/replay:
 *   post:
 *     summary: "Replay a failed/dead webhook event"
 *     description: "Permission: marketingSettings:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/webhook-events/:id/replay', requirePermission('marketingSettings', 'update'), c.replayWebhook);

/**
 * @swagger
 * /api/v1/marketing/posts/{id}/attempts:
 *   get:
 *     summary: "Publishing attempts per channel: when each ran, how it ended, safe error codes (no provider payloads or tokens)"
 *     description: "Permission: marketing:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/posts/:id/attempts', requirePermission('marketing', 'read'), c.listAttemptsH);

/**
 * @swagger
 * /api/v1/marketing/audiences/{id}/refresh:
 *   post:
 *     summary: "Recount a segment now (time-boxed; the previous count is kept if the query is too slow)"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/audiences/:id/refresh', requirePermission('marketing', 'update'), c.refreshSegmentH);

/**
 * @swagger
 * /api/v1/marketing/conversations/{id}/messages/{messageId}/retry:
 *   post:
 *     summary: "Retry a reply that failed AND is safe to repeat (the platform never accepted it). Requires Idempotency-Key"
 *     description: "Permission: marketingInbox:write. A failure that may have reached the customer is refused with an explanation."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/conversations/:id/messages/:messageId/retry', L.send, requirePermission('marketingInbox', 'write'), idempotent(true), c.retryMessageH);

/**
 * @swagger
 * /api/v1/marketing/contacts/{id}/data-export:
 *   get:
 *     summary: "Everything held about one person (contact, consent history, conversations, campaign sends) as JSON. Audited"
 *     description: "Permission: marketing:update."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/contacts/:id/data-export', L.export, requirePermission('marketing', 'update'), c.exportContactData);

/**
 * @swagger
 * /api/v1/marketing/contacts/{id}/erase:
 *   post:
 *     summary: "Erase a person from Marketing (body { confirm: true }). Keeps only an opt-out suppression record if they opted out. Audited"
 *     description: "Permission: marketing:delete."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.post('/contacts/:id/erase', requirePermission('marketing', 'delete'), c.eraseContactH);

/**
 * @swagger
 * /api/v1/marketing/ops/metrics:
 *   get:
 *     summary: "This workspace queue depths, oldest waiting job, dead letters and insight freshness"
 *     description: "Permission: marketingSettings:read."
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ data, meta }" }
 *       4XX: { description: "{ error: { code, message, requestId, details } }" }
 */
router.get('/ops/metrics', requirePermission('marketingSettings', 'read'), c.opsMetricsH);

export default router;
