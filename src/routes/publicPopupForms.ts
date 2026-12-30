import { Router } from 'express';
import { rateLimit } from '../middleware/rateLimit';
import { getConfig, getSharedPopup, serveRuntime, submitPopup, trackEvents } from '../controllers/publicPopupForms';

// Mounted at /api/public/popup-forms (and /api/v1/public/popup-forms), BEFORE
// helmet in index.ts: the runtime script is loaded cross-origin by customers'
// websites, which helmet's default Cross-Origin-Resource-Policy would block.
// CORS here is open (origin: true); the per-workspace allowed-domains list is
// enforced inside the controllers.

import { popupByIdGate, popupByKeyGate, popupBySlugGate } from '../middleware/publicSwitch';

const router = Router();

const configLimiter = rateLimit({ windowMs: 60_000, max: 120 });
const eventLimiter = rateLimit({ windowMs: 60_000, max: 300 });
// Coarse backstop; the workspace's own per-minute limit is applied in the controller.
const submitLimiter = rateLimit({ windowMs: 60_000, max: 30, message: 'Too many submissions. Please wait a minute and try again.' });

/**
 * @swagger
 * tags:
 *   name: Public Popup Forms
 *   description: Unauthenticated endpoints used by the popup runtime on customers' websites
 */

/**
 * @swagger
 * /api/public/popup-forms/popup.js:
 *   get:
 *     summary: The popup runtime script
 *     description: 'Install with <script src="…/api/public/popup-forms/popup.js" data-key="pk_…" async></script>'
 *     tags: [Public Popup Forms]
 *     responses: { 200: { description: JavaScript } }
 */
router.get('/popup.js', serveRuntime);

/**
 * @swagger
 * /api/public/popup-forms/config:
 *   get:
 *     summary: Live popups for a website (published, campaign active), pre-filtered by page and device
 *     tags: [Public Popup Forms]
 *     parameters:
 *       - { in: query, name: key, required: true, schema: { type: string, example: pk_0123… } }
 *       - { in: query, name: url, schema: { type: string } }
 *       - { in: query, name: device, schema: { type: string, enum: [desktop, tablet, mobile] } }
 *     responses:
 *       200: { description: "{ settings, popups[] } — public fields only" }
 *       403: { description: Origin not in the workspace's allowed domains }
 *       404: { description: Unknown key }
 */
router.get('/config', configLimiter, popupByKeyGate, getConfig);

/**
 * @swagger
 * /api/public/popup-forms/share/{slug}:
 *   get:
 *     summary: One published popup by slug (share URL, QR code, ?cubigent_popup=)
 *     tags: [Public Popup Forms]
 *     parameters: [{ in: path, name: slug, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "{ key, settings, popup }" }, 404: { description: Not published } }
 */
router.get('/share/:slug', configLimiter, popupBySlugGate, getSharedPopup);

/**
 * @swagger
 * /api/public/popup-forms/{popupId}/events:
 *   post:
 *     summary: Record runtime events (viewed, engaged, form_started, field_interaction, closed, abandoned)
 *     description: Accepts one event or { events:[…] } (max 20). `submitted` is recorded by the submit endpoint only.
 *     tags: [Public Popup Forms]
 *     parameters: [{ in: path, name: popupId, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [key, event_type]
 *             properties:
 *               key: { type: string }
 *               event_type: { type: string, enum: [viewed, engaged, form_started, field_interaction, closed, abandoned] }
 *               visitor_id: { type: string }
 *               session_id: { type: string }
 *               page_url: { type: string }
 *               referrer: { type: string }
 *               utm_source: { type: string }
 *               utm_medium: { type: string }
 *               utm_campaign: { type: string }
 *               device: { type: string, enum: [desktop, tablet, mobile] }
 *               visitor_type: { type: string, enum: [new, returning] }
 *     responses: { 202: { description: Accepted }, 403: { description: Bad key / origin } }
 */
router.post('/:popupId/events', eventLimiter, popupByIdGate, trackEvents);

/**
 * @swagger
 * /api/public/popup-forms/{popupId}/submit:
 *   post:
 *     summary: Submit a popup form
 *     description: Key + origin checked, rate limited, bot/honeypot/timing checks, optional CAPTCHA, field validation, duplicate protection (client_submission_id + 10-minute content hash), input sanitisation, audit log for rejections.
 *     tags: [Public Popup Forms]
 *     parameters: [{ in: path, name: popupId, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [key, data]
 *             properties:
 *               key: { type: string }
 *               data: { type: object, description: 'Answers keyed by field id' }
 *               client_submission_id: { type: string }
 *               _hp: { type: string, description: Honeypot — must be empty }
 *               _t: { type: integer, description: Milliseconds the popup was open before submitting }
 *               captcha_token: { type: string }
 *               consent: { type: boolean }
 *               page_url: { type: string }
 *               landing_page: { type: string }
 *               referrer: { type: string }
 *               utm_source: { type: string }
 *               utm_medium: { type: string }
 *               utm_campaign: { type: string }
 *               utm_term: { type: string }
 *               utm_content: { type: string }
 *     responses:
 *       201: { description: "{ ok, success } — success behaviour to run" }
 *       400: { description: Missing data / CAPTCHA failed }
 *       422: { description: "VALIDATION_FAILED with errors keyed by field id" }
 *       429: { description: Rate limited }
 */
router.post('/:popupId/submit', submitLimiter, popupByIdGate, submitPopup);

export default router;
