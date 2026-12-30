import { Router } from 'express';
import { requireOwnerOrAdminAccess } from '../middleware/auth';
import {
  getSettings, updateSettings,
  listTemplates, getTemplate, updateTemplate, resetTemplate, previewTemplate,
  getCredits, getCreditLedger, listLogs, getLog,
} from '../controllers/emailNotifications';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Email Notifications
 *   description: >
 *     Email notification settings (workspace owner and Admin-access members) (one on/off row per module, plus
 *     locked platform rows), editable email templates, workspace email credits, and the
 *     email log. Recipients are never configurable — emails go to the same people the
 *     in-app notification targets.
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     EmailCategorySetting:
 *       type: object
 *       properties:
 *         key: { type: string, example: leads }
 *         label: { type: string, example: Leads }
 *         description: { type: string }
 *         locked: { type: boolean, description: Always on — the checkbox is shown checked and disabled }
 *         chargeable: { type: boolean, description: Uses workspace email credits (1 per recipient) }
 *         channels:
 *           type: object
 *           properties:
 *             email:
 *               type: object
 *               properties:
 *                 enabled: { type: boolean }
 *                 locked: { type: boolean }
 *     EmailNotificationSettings:
 *       type: object
 *       properties:
 *         channels:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               key: { type: string, example: email }
 *               label: { type: string, example: Email }
 *         groups:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               key: { type: string, enum: [platform, module] }
 *               label: { type: string }
 *               categories:
 *                 type: array
 *                 items: { $ref: '#/components/schemas/EmailCategorySetting' }
 *     EmailTemplate:
 *       type: object
 *       properties:
 *         emailType: { type: string, example: lead.assigned }
 *         label: { type: string, example: Lead assigned }
 *         category:
 *           type: object
 *           properties:
 *             key: { type: string }
 *             label: { type: string }
 *         audience: { type: string, enum: [team, submitter] }
 *         variables:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               key: { type: string, example: recipient.name }
 *               description: { type: string }
 *         allowButtonUrl: { type: boolean, description: Only submitter confirmations can set a button URL }
 *         isCustomized: { type: boolean }
 *         subject: { type: string }
 *         body: { type: string, description: 'Plain text with {{variables}}; a blank line starts a new paragraph' }
 *         buttonText: { type: string, description: Empty = no button }
 *         buttonUrl: { type: string, nullable: true }
 *         defaults:
 *           type: object
 *           properties:
 *             subject: { type: string }
 *             body: { type: string }
 *             buttonText: { type: string }
 *         updatedAt: { type: string, format: date-time, nullable: true }
 *     EmailCredits:
 *       type: object
 *       properties:
 *         planCredits: { type: integer, description: Monthly allowance (resets every period, no rollover) }
 *         purchasedCredits: { type: integer, description: Top-ups (carry over) }
 *         totalCredits: { type: integer }
 *         usedCredits: { type: integer }
 *         reservedCredits: { type: integer, description: Held by queued emails not yet sent }
 *         remainingCredits: { type: integer }
 *         availableCredits: { type: integer, description: remaining minus reserved }
 *         usedPercent: { type: number }
 *         remainingPercent: { type: number }
 *         warningLevel: { type: string, enum: [ok, low25, low10, low5, exhausted] }
 *         periodStart: { type: string, format: date-time }
 *         periodEnd: { type: string, format: date-time }
 *     EmailLog:
 *       type: object
 *       properties:
 *         _id: { type: string }
 *         category: { type: string }
 *         categoryLabel: { type: string }
 *         emailType: { type: string }
 *         emailTypeLabel: { type: string }
 *         toEmail: { type: string }
 *         toName: { type: string, nullable: true }
 *         recipientModel: { type: string, enum: [User, TeamMember, External], nullable: true }
 *         subject: { type: string }
 *         status: { type: string, enum: [queued, sending, sent, failed, cancelled] }
 *         cancelReason: { type: string, nullable: true, example: insufficient_credits }
 *         creditStatus: { type: string, enum: [free, reserved, consumed, released, blocked] }
 *         attempts: { type: integer }
 *         lastError: { type: string, nullable: true }
 *         module: { type: string, nullable: true }
 *         entityId: { type: string, nullable: true }
 *         event: { type: string, nullable: true }
 *         sentAt: { type: string, format: date-time, nullable: true }
 *         createdAt: { type: string, format: date-time }
 */

/**
 * @swagger
 * /api/email-notifications/settings:
 *   get:
 *     summary: Notification settings page — every category row with its on/off state (owner or Admin access)
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Settings
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/EmailNotificationSettings' }
 *       403: { description: Owner access required }
 *   put:
 *     summary: Turn category rows on/off (owner or Admin access). Send only the rows that changed.
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [categories]
 *             properties:
 *               categories:
 *                 type: object
 *                 additionalProperties:
 *                   type: object
 *                   properties:
 *                     email: { type: boolean }
 *                 example: { leads: { email: false }, productUpdates: { email: false } }
 *     responses:
 *       200: { description: Updated settings (same shape as GET) }
 *       400: { description: Unknown category, bad value, or trying to switch off a locked row }
 */
router.get('/settings', requireOwnerOrAdminAccess, getSettings);
router.put('/settings', requireOwnerOrAdminAccess, updateSettings);

/**
 * @swagger
 * /api/email-notifications/templates:
 *   get:
 *     summary: List every editable email template (custom or built-in default) (owner or Admin access)
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: category
 *         schema: { type: string }
 *         description: Only templates in this category (e.g. leads, formsSubmitter)
 *     responses:
 *       200:
 *         description: Templates
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 templates:
 *                   type: array
 *                   items: { $ref: '#/components/schemas/EmailTemplate' }
 */
router.get('/templates', requireOwnerOrAdminAccess, listTemplates);

/**
 * @swagger
 * /api/email-notifications/templates/{emailType}:
 *   get:
 *     summary: Get one email template (owner or Admin access)
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: emailType, required: true, schema: { type: string }, example: lead.assigned }
 *     responses:
 *       200: { description: Template }
 *       404: { description: Unknown or non-editable email type }
 *   put:
 *     summary: Set (create or replace) the workspace's template for an email type (owner or Admin access)
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: emailType, required: true, schema: { type: string }, example: form.submitterConfirmation }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [subject, body]
 *             properties:
 *               subject: { type: string, maxLength: 200, example: 'Thanks for reaching out, {{submitter.name}}' }
 *               body: { type: string, maxLength: 5000, example: "Hi {{submitter.name}},\n\nWe got your message and will reply within one business day.\n\n{{submission.summary}}" }
 *               buttonText: { type: string, maxLength: 40, example: Visit our website }
 *               buttonUrl: { type: string, description: Absolute http(s) URL — submitter confirmation emails only }
 *     responses:
 *       200: { description: Saved template }
 *       400: { description: Validation error (e.g. unknown variable, subject too long) }
 *       404: { description: Unknown or non-editable email type }
 *   delete:
 *     summary: Reset an email type back to the built-in default template (owner or Admin access)
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: emailType, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Default template }
 */
router.get('/templates/:emailType', requireOwnerOrAdminAccess, getTemplate);
router.put('/templates/:emailType', requireOwnerOrAdminAccess, updateTemplate);
router.delete('/templates/:emailType', requireOwnerOrAdminAccess, resetTemplate);

/**
 * @swagger
 * /api/email-notifications/templates/{emailType}/preview:
 *   post:
 *     summary: Render a template with sample data (owner or Admin access). Pass unsaved draft fields to preview them; omitted fields use the saved template.
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: emailType, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               subject: { type: string }
 *               body: { type: string }
 *               buttonText: { type: string }
 *               buttonUrl: { type: string }
 *     responses:
 *       200:
 *         description: Rendered preview
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 preview:
 *                   type: object
 *                   properties:
 *                     subject: { type: string }
 *                     html: { type: string }
 *                     text: { type: string }
 *       400: { description: Validation error }
 */
router.post('/templates/:emailType/preview', requireOwnerOrAdminAccess, previewTemplate);

/**
 * @swagger
 * /api/email-notifications/credits:
 *   get:
 *     summary: Workspace email credit balance + this period's usage by category (owner or Admin access)
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Credits and usage
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 credits: { $ref: '#/components/schemas/EmailCredits' }
 *                 usage:
 *                   type: object
 *                   properties:
 *                     periodStart: { type: string, format: date-time }
 *                     totals:
 *                       type: object
 *                       properties:
 *                         queued: { type: integer }
 *                         sending: { type: integer }
 *                         sent: { type: integer }
 *                         failed: { type: integer }
 *                         cancelled: { type: integer }
 *                         deliveryRate: { type: number, nullable: true, description: sent / (sent + failed) as a percentage }
 *                     byCategory:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           category: { type: string }
 *                           label: { type: string }
 *                           chargeable: { type: boolean }
 *                           sent: { type: integer }
 *                           failed: { type: integer }
 *                           cancelled: { type: integer }
 *                           queued: { type: integer }
 *                           sending: { type: integer }
 */
router.get('/credits', requireOwnerOrAdminAccess, getCredits);

/**
 * @swagger
 * /api/email-notifications/credits/ledger:
 *   get:
 *     summary: Credit history — allocations, emails consumed, top-ups, expiries (owner or Admin access)
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: type, schema: { type: string, enum: [PLAN_ALLOCATION, EMAIL_CONSUMED, EMAIL_VERIFICATION, CREDIT_ADJUSTMENT, CREDIT_EXPIRED] } }
 *       - { in: query, name: from, schema: { type: string, example: '2026-09-01' }, description: 'YYYY-MM-DD (IST day, inclusive)' }
 *       - { in: query, name: to, schema: { type: string, example: '2026-09-30' } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 30, maximum: 100 } }
 *     responses:
 *       200: { description: '{ total, page, limit, entries[] }' }
 */
router.get('/credits/ledger', requireOwnerOrAdminAccess, getCreditLedger);

/**
 * @swagger
 * /api/email-notifications/logs:
 *   get:
 *     summary: Email log — every email the workspace sent, queued, failed or had blocked (owner or Admin access)
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string }, description: 'Comma-separated: queued,sending,sent,failed,cancelled' }
 *       - { in: query, name: category, schema: { type: string }, description: Comma-separated category keys }
 *       - { in: query, name: emailType, schema: { type: string } }
 *       - { in: query, name: q, schema: { type: string }, description: Search recipient email/name or subject }
 *       - { in: query, name: from, schema: { type: string }, description: 'YYYY-MM-DD (IST day, inclusive)' }
 *       - { in: query, name: to, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200:
 *         description: Paginated log (without email bodies)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total: { type: integer }
 *                 page: { type: integer }
 *                 limit: { type: integer }
 *                 logs:
 *                   type: array
 *                   items: { $ref: '#/components/schemas/EmailLog' }
 */
router.get('/logs', requireOwnerOrAdminAccess, listLogs);

/**
 * @swagger
 * /api/email-notifications/logs/{id}:
 *   get:
 *     summary: One email with its rendered HTML/text (owner or Admin access). OTP emails are stored redacted (bodyRedacted = true, html = null).
 *     tags: [Email Notifications]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ log }' }
 *       404: { description: Not found }
 */
router.get('/logs/:id', requireOwnerOrAdminAccess, getLog);

export default router;
