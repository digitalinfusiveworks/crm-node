import { Router } from 'express';
import { requireAuth, requireOwnerOrAdminAccess, requirePermission } from '../middleware/auth';
import {
  archivePopup, createPopup, deletePopup, duplicatePopup, getMeta, getOverviewAnalytics, getPopup, getPopupAnalytics,
  getSettings, listAuditLog, listPopups, listVersions, pausePopup, previewPopup, publishPopup, restoreVersion,
  rotateKey, unarchivePopup, updatePopup, updateSettings, validatePopup,
} from '../controllers/popupForms';
import {
  createPopupFromTemplate, createTemplate, deleteTemplate, getTemplate, listTemplates, updateTemplate,
} from '../controllers/popupTemplates';
import {
  addCampaignPopups, createCampaign, deleteCampaign, getCampaign, getCampaignAnalytics, listCampaigns,
  removeCampaignPopup, updateCampaign,
} from '../controllers/popupCampaigns';
import {
  assignSubmissions, bulkDelete, bulkTag, createLeadFromSubmission, deleteSubmission, exportSubmissions,
  getSubmission, listSubmissions,
} from '../controllers/popupSubmissions';

// Mounted at /api/popup-forms (and the handover's /api/v1/popup-forms alias).
//
// Permissions map the handover's granular list (§21) onto the workspace's
// existing module × {read, write, update, delete} model, module key
// `popupForms`:
//   popup_forms.view / submissions.view / submissions.export / analytics.view → read
//   popup_forms.create                                                        → write
//   popup_forms.edit / publish / pause / settings.manage                      → update
//   popup_forms.delete                                                        → delete
// Security-sensitive settings (custom HTML, CAPTCHA secret, IP storage,
// allowed domains) and key rotation additionally require owner/Admin.
// Static paths are registered before /:id so they're never read as an id.

const router = Router();
const P = (action: 'read' | 'write' | 'update' | 'delete') => [requireAuth, requirePermission('popupForms', action)];

/**
 * @swagger
 * tags:
 *   name: Popup Forms
 *   description: Website popups — builder, display & audience rules, campaigns, submissions, analytics and settings
 */

/**
 * @swagger
 * /api/popup-forms/meta:
 *   get:
 *     summary: Enums, labels, limits and pickers (assignees, teams, campaigns) for the builder
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Builder metadata incl. limits.maxDelaySeconds and the workspace public key }
 */
router.get('/meta', ...P('read'), getMeta);

/**
 * @swagger
 * /api/popup-forms/analytics:
 *   get:
 *     summary: Analytics overview — KPIs, funnel, daily series and breakdowns
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: popup_id, schema: { type: string } }
 *       - { in: query, name: campaign_id, schema: { type: string } }
 *       - { in: query, name: start_date, schema: { type: string, example: '2026-09-01' } }
 *       - { in: query, name: end_date, schema: { type: string, example: '2026-09-30' } }
 *       - { in: query, name: device, schema: { type: string, enum: [desktop, tablet, mobile] } }
 *       - { in: query, name: source, schema: { type: string, description: 'Referrer host, or "direct"' } }
 *       - { in: query, name: utm_source, schema: { type: string } }
 *     responses:
 *       200: { description: "{ range, kpis, funnel, timeseries, breakdowns }" }
 */
router.get('/analytics', ...P('read'), getOverviewAnalytics);

/**
 * @swagger
 * /api/popup-forms/settings:
 *   get:
 *     summary: Workspace popup settings and public key (CAPTCHA secret is never returned)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Settings } }
 *   put:
 *     summary: Update workspace popup settings
 *     description: Defaults, tracking, CRM/notification defaults, spam protection, allowed domains, time-delay limit. Changing custom HTML, CAPTCHA keys, IP storage or allowed domains requires owner/Admin.
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { settings: { type: object } } }
 *     responses:
 *       200: { description: Updated settings }
 *       403: { description: Sensitive setting changed by a non-admin }
 */
router.get('/settings', ...P('read'), getSettings);
router.put('/settings', ...P('update'), updateSettings);

/**
 * @swagger
 * /api/popup-forms/settings/rotate-key:
 *   post:
 *     summary: Generate a new public key (the old one stops working immediately)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: "{ publicKey }" } }
 */
router.post('/settings/rotate-key', requireOwnerOrAdminAccess, rotateKey);

/**
 * @swagger
 * /api/popup-forms/audit-log:
 *   get:
 *     summary: Popup Forms audit trail (owner/Admin)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: entityType, schema: { type: string, enum: [popup, campaign, template, submission, settings, public] } }
 *       - { in: query, name: entityId, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *     responses: { 200: { description: Paginated audit entries } }
 */
router.get('/audit-log', requireOwnerOrAdminAccess, listAuditLog);

// ─── Templates ──────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/popup-forms/templates:
 *   get:
 *     summary: List templates (10 built-in + the workspace's own)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: "{ templates }" } }
 *   post:
 *     summary: Save a workspace template (from scratch, or from an existing popup via popupId)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { name: { type: string }, description: { type: string }, popupId: { type: string } } }
 *     responses: { 201: { description: Template created } }
 */
router.get('/templates', ...P('read'), listTemplates);
router.post('/templates', ...P('write'), createTemplate);

/**
 * @swagger
 * /api/popup-forms/templates/{id}:
 *   get:
 *     summary: Get a template
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Template }, 404: { description: Not found } }
 *   put:
 *     summary: Update a workspace template (built-in templates are read-only)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Updated }, 403: { description: Built-in template } }
 *   delete:
 *     summary: Delete a workspace template
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Deleted }, 403: { description: Built-in template } }
 */
router.get('/templates/:id', ...P('read'), getTemplate);
router.put('/templates/:id', ...P('update'), updateTemplate);
router.delete('/templates/:id', ...P('delete'), deleteTemplate);

/**
 * @swagger
 * /api/popup-forms/templates/{id}/create:
 *   post:
 *     summary: Create a draft popup from a template
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { name: { type: string }, campaignId: { type: string } } }
 *     responses: { 201: { description: "{ popup }" } }
 */
router.post('/templates/:id/create', ...P('write'), createPopupFromTemplate);

// ─── Campaigns ──────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/popup-forms/campaigns:
 *   get:
 *     summary: List campaigns with popup counts, views, submissions and conversion rate
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [draft, active, paused, completed, archived, all] } }
 *       - { in: query, name: search, schema: { type: string } }
 *     responses: { 200: { description: "{ campaigns }" } }
 *   post:
 *     summary: Create a campaign
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string }
 *               description: { type: string }
 *               status: { type: string, enum: [draft, active, paused, completed, archived] }
 *               startAt: { type: string, format: date-time }
 *               endAt: { type: string, format: date-time }
 *               popupIds: { type: array, items: { type: string } }
 *     responses: { 201: { description: Created } }
 */
router.get('/campaigns', ...P('read'), listCampaigns);
router.post('/campaigns', ...P('write'), createCampaign);

/**
 * @swagger
 * /api/popup-forms/campaigns/{id}:
 *   get:
 *     summary: Campaign with its popups
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ campaign, popups }" } }
 *   put:
 *     summary: Update a campaign (name, description, dates, status, color)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Updated } }
 *   delete:
 *     summary: Delete a campaign (its popups are kept, ungrouped)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Deleted } }
 */
router.get('/campaigns/:id', ...P('read'), getCampaign);
router.put('/campaigns/:id', ...P('update'), updateCampaign);
router.delete('/campaigns/:id', ...P('delete'), deleteCampaign);

/**
 * @swagger
 * /api/popup-forms/campaigns/{id}/popups:
 *   post:
 *     summary: Add popups to a campaign
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { popupIds: { type: array, items: { type: string } } } }
 *     responses: { 200: { description: Added } }
 */
router.post('/campaigns/:id/popups', ...P('update'), addCampaignPopups);

/**
 * @swagger
 * /api/popup-forms/campaigns/{id}/popups/{popupId}:
 *   delete:
 *     summary: Remove a popup from a campaign
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: popupId, required: true, schema: { type: string } }
 *     responses: { 200: { description: Removed } }
 */
router.delete('/campaigns/:id/popups/:popupId', ...P('update'), removeCampaignPopup);

/**
 * @swagger
 * /api/popup-forms/campaigns/{id}/analytics:
 *   get:
 *     summary: Analytics for one campaign (same shape as the overview)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Analytics } }
 */
router.get('/campaigns/:id/analytics', ...P('read'), getCampaignAnalytics);

// ─── Submissions ────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/popup-forms/submissions:
 *   get:
 *     summary: List submissions
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: popup_id, schema: { type: string } }
 *       - { in: query, name: campaign_id, schema: { type: string } }
 *       - { in: query, name: start_date, schema: { type: string } }
 *       - { in: query, name: end_date, schema: { type: string } }
 *       - { in: query, name: source, schema: { type: string } }
 *       - { in: query, name: utm_source, schema: { type: string } }
 *       - { in: query, name: device, schema: { type: string } }
 *       - { in: query, name: crm_status, schema: { type: string, enum: [lead_created, lead_updated, deal_created, skipped, no_match, failed, with_lead, without_lead] } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses: { 200: { description: "{ submissions, pagination, facets }" } }
 */
router.get('/submissions', ...P('read'), listSubmissions);

/**
 * @swagger
 * /api/popup-forms/submissions/export:
 *   post:
 *     summary: Export submissions as CSV (filtered set, or explicit ids)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { ids: { type: array, items: { type: string } }, filters: { type: object } } }
 *     responses:
 *       200: { description: CSV file (UTF-8 with BOM) }
 *       413: { description: More than 50,000 rows }
 */
router.post('/submissions/export', ...P('read'), exportSubmissions);

/**
 * @swagger
 * /api/popup-forms/submissions/bulk-delete:
 *   post:
 *     summary: Delete several submissions
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { ids: { type: array, items: { type: string } } } }
 *     responses: { 200: { description: Deleted } }
 */
router.post('/submissions/bulk-delete', ...P('delete'), bulkDelete);

/**
 * @swagger
 * /api/popup-forms/submissions/bulk-assign:
 *   post:
 *     summary: Assign several submissions (and their leads) to a user
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { ids: { type: array, items: { type: string } }, assigneeId: { type: string }, assigneeModel: { type: string, enum: [User, TeamMember] } } }
 *     responses: { 200: { description: Assigned } }
 */
router.post('/submissions/bulk-assign', ...P('update'), requirePermission('leads', 'update'), assignSubmissions);

/**
 * @swagger
 * /api/popup-forms/submissions/bulk-tag:
 *   post:
 *     summary: Add tags to several submissions (and their leads)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { ids: { type: array, items: { type: string } }, tags: { type: array, items: { type: string } } } }
 *     responses: { 200: { description: Tagged } }
 */
router.post('/submissions/bulk-tag', ...P('update'), bulkTag);

/**
 * @swagger
 * /api/popup-forms/submissions/{id}:
 *   get:
 *     summary: Submission detail with its lifecycle events and linked lead
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ submission, events }" } }
 *   delete:
 *     summary: Delete a submission
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Deleted } }
 */
router.get('/submissions/:id', ...P('read'), getSubmission);
router.delete('/submissions/:id', ...P('delete'), deleteSubmission);

/**
 * @swagger
 * /api/popup-forms/submissions/{id}/create-lead:
 *   post:
 *     summary: Create (or link) the CRM lead for a submission
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { assigneeId: { type: string }, assigneeModel: { type: string } } }
 *     responses: { 201: { description: "{ leadId, crmStatus }" }, 409: { description: Already has a lead } }
 */
router.post('/submissions/:id/create-lead', ...P('read'), requirePermission('leads', 'write'), createLeadFromSubmission);

/**
 * @swagger
 * /api/popup-forms/submissions/{id}/assign:
 *   post:
 *     summary: Assign one submission (and its lead)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Assigned } }
 */
router.post('/submissions/:id/assign', ...P('update'), requirePermission('leads', 'update'), assignSubmissions);

// ─── Popups ─────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/popup-forms:
 *   get:
 *     summary: List popups
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [draft, published, paused, archived, all] }, description: 'Archived popups are hidden unless asked for' }
 *       - { in: query, name: campaign_id, schema: { type: string }, description: 'Campaign id, or "none"' }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: type, schema: { type: string } }
 *       - { in: query, name: sort, schema: { type: string, enum: [updated, created, name, views, submissions] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses: { 200: { description: "{ popups, pagination, statusCounts }" } }
 *   post:
 *     summary: Create a popup (optionally from templateId)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { name: { type: string }, templateId: { type: string }, campaignId: { type: string }, type: { type: string } } }
 *     responses: { 201: { description: "{ popup }" } }
 */
router.get('/', ...P('read'), listPopups);
router.post('/', ...P('write'), createPopup);

/**
 * @swagger
 * /api/popup-forms/{id}:
 *   get:
 *     summary: Get a popup's full draft config
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ popup }" } }
 *   put:
 *     summary: Update the draft (any subset of name, description, type, campaignId, content, fields, design, displayRules, targeting, frequency, success, crm, notifications)
 *     description: Send expectedUpdatedAt for optimistic locking (409 STALE_WRITE). Editing a published popup changes the draft only — publish again to push it live.
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ popup }" }, 409: { description: STALE_WRITE } }
 *   delete:
 *     summary: Delete a popup (and hide its submissions)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Deleted } }
 */
router.get('/:id', ...P('read'), getPopup);
router.put('/:id', ...P('update'), updatePopup);
router.delete('/:id', ...P('delete'), deletePopup);

/**
 * @swagger
 * /api/popup-forms/{id}/duplicate:
 *   post:
 *     summary: Duplicate as a new draft
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 201: { description: "{ popup }" } }
 */
router.post('/:id/duplicate', ...P('write'), duplicatePopup);

/**
 * @swagger
 * /api/popup-forms/{id}/validate:
 *   get:
 *     summary: Run the publish checks without publishing
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ valid, issues[] }" } }
 */
router.get('/:id/validate', ...P('read'), validatePopup);

/**
 * @swagger
 * /api/popup-forms/{id}/publish:
 *   post:
 *     summary: Validate and publish (snapshots a new version; also resumes a paused popup)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "{ popup, warnings[] }" }
 *       422: { description: "POPUP_INVALID with issues[]" }
 */
router.post('/:id/publish', ...P('update'), publishPopup);

/**
 * @swagger
 * /api/popup-forms/{id}/pause:
 *   post:
 *     summary: Pause a published popup (stops showing on websites)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ popup }" } }
 */
router.post('/:id/pause', ...P('update'), pausePopup);

/**
 * @swagger
 * /api/popup-forms/{id}/archive:
 *   post:
 *     summary: Archive a popup
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ popup }" } }
 */
router.post('/:id/archive', ...P('update'), archivePopup);

/**
 * @swagger
 * /api/popup-forms/{id}/unarchive:
 *   post:
 *     summary: Restore an archived popup to draft
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ popup }" } }
 */
router.post('/:id/unarchive', ...P('update'), unarchivePopup);

/**
 * @swagger
 * /api/popup-forms/{id}/preview:
 *   get:
 *     summary: The popup in the public runtime's shape (draft, or ?version=published)
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: version, schema: { type: string, enum: [draft, published] } }
 *     responses: { 200: { description: "{ source, popup }" } }
 */
router.get('/:id/preview', ...P('read'), previewPopup);

/**
 * @swagger
 * /api/popup-forms/{id}/analytics:
 *   get:
 *     summary: Analytics for one popup
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Analytics } }
 */
router.get('/:id/analytics', ...P('read'), getPopupAnalytics);

/**
 * @swagger
 * /api/popup-forms/{id}/versions:
 *   get:
 *     summary: Publish history
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ versions }" } }
 */
router.get('/:id/versions', ...P('read'), listVersions);

/**
 * @swagger
 * /api/popup-forms/{id}/versions/{version}/restore:
 *   post:
 *     summary: Load a published version back into the draft
 *     tags: [Popup Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: version, required: true, schema: { type: integer } }
 *     responses: { 200: { description: "{ popup }" } }
 */
router.post('/:id/versions/:version/restore', ...P('update'), restoreVersion);

export default router;
