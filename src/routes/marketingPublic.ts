import { Router } from 'express';
import { rateLimit } from '../middleware/rateLimit';
import { requestId } from '../services/marketing/http';
import * as c from '../controllers/marketing';
import { platformMetricsText } from '../services/marketing/opsService';
import { safeEqual } from '../services/marketing/tokenCrypto';

/**
 * Public Marketing endpoints — no login, each authenticated another way:
 *
 *  Webhooks   mounted in index.ts with express.raw() BEFORE any JSON parser (the signature is over the exact bytes).
 *             GET  = Meta's subscription handshake (verify token)      POST = events (X-Hub-Signature-256 over the raw body)
 *             Acknowledges fast; processing is asynchronous (jobs/marketingJobs.ts). Mounted at both
 *             /api/v1/marketing/webhooks and /api/v1/webhooks per the handover.
 *  OAuth      GET /api/v1/marketing/integrations/:provider/callback — the browser returns here from the provider; the
 *             single-use `state` is the credential. Always ends in a redirect to OUR integrations screen.
 */
export const webhookRoutes = Router();
webhookRoutes.use(requestId);
webhookRoutes.use(rateLimit({ windowMs: 60_000, max: 1200, code: 'RATE_LIMITED', message: 'Too many requests.' }));

/**
 * @swagger
 * /api/v1/marketing/webhooks/{provider}:
 *   get:
 *     summary: Provider subscription handshake (hub.mode / hub.verify_token / hub.challenge)
 *     tags: [Marketing]
 *     parameters: [{ in: path, name: provider, required: true, schema: { type: string, enum: [meta, whatsapp] } }]
 *     responses: { 200: { description: Challenge echoed }, 403: { description: Token mismatch } }
 *   post:
 *     summary: Receive provider events. Verified by X-Hub-Signature-256 over the raw body; stored durably, processed asynchronously.
 *     tags: [Marketing]
 *     parameters: [{ in: path, name: provider, required: true, schema: { type: string, enum: [meta, whatsapp] } }]
 *     responses: { 200: { description: Stored }, 401: { description: Invalid signature }, 500: { description: Try again (the provider will re-deliver) } }
 */
webhookRoutes.get('/:provider', c.webhookVerify);
webhookRoutes.post('/:provider', c.webhookReceive);

export const oauthCallbackRoutes = Router();
oauthCallbackRoutes.use(rateLimit({ windowMs: 10 * 60_000, max: 120, code: 'RATE_LIMITED', message: 'Too many requests.' }));
/**
 * @swagger
 * /api/v1/marketing/integrations/{provider}/callback:
 *   get:
 *     summary: OAuth callback. Validates the single-use state, exchanges the code server-side, stores encrypted tokens, redirects to the app.
 *     tags: [Marketing]
 *     parameters: [{ in: path, name: provider, required: true, schema: { type: string } }]
 *     responses: { 302: { description: Redirect to /dashboard/marketing/integrations?connected=… or ?error=… } }
 */
oauthCallbackRoutes.get('/:provider/callback', c.oauthCallback);

/**
 * GET /api/v1/marketing/metrics — platform-wide health aggregates in Prometheus text format, for a scraper.
 * Off unless MARKETING_METRICS_TOKEN is set (then 404, so its existence isn't advertised); the scraper sends
 * `Authorization: Bearer <token>`. Aggregates only — no tenant identifiers, no personal data.
 */
export const metricsRoutes = Router();
metricsRoutes.get('/', async (req, res) => {
  const token = process.env.MARKETING_METRICS_TOKEN;
  if (!token) { res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'Not found.' } }); return; }
  const given = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!given || !safeEqual(given, token)) { res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'A valid metrics token is required.' } }); return; }
  try { res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8'); res.send(await platformMetricsText()); }
  catch { res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Metrics are unavailable right now.' } }); }
});
