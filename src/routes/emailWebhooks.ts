import crypto from 'crypto';
import express, { Request, Response } from 'express';
import { handleMailEvent } from '../services/emailFeedback';
import { InvalidSnsMessage, isSnsUrl, readBrevoEvent, readSesEvent, verifySns } from '../services/sesEvents';

/**
 * Delivery events from the email providers. Mounted before any JSON parser (app.ts): each route reads the raw body.
 *   POST /api/webhooks/ses    Amazon SES through SNS. Trusted by its SNS signature and our topic (SES_SNS_TOPIC_ARN).
 *   POST /api/webhooks/brevo  Brevo. Trusted by `Authorization: Bearer <BREVO_WEBHOOK_TOKEN>`.
 * 403 = not genuine. 500 = we failed, please send it again. Otherwise 200, also for events we do not use.
 */
const router = express.Router();
const raw = express.raw({ type: () => true, limit: '1mb' });
const body = (req: Request): string => (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');
const parse = (s: string): any => { try { return JSON.parse(s); } catch { return undefined; } };

router.post('/ses', raw, async (req: Request, res: Response) => {
  try {
    const msg = await verifySns(body(req));
    if (msg.Type === 'SubscriptionConfirmation') {
      if (!isSnsUrl(msg.SubscribeURL)) { res.status(403).end(); return; }
      const r = await fetch(msg.SubscribeURL, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(`SNS subscription confirmation failed: ${r.status}`);
      console.log('[email/ses] SNS subscription confirmed');
    } else if (msg.Type === 'Notification') {
      const event = parse(msg.Message); // SES also sends a plain-text test message
      if (event) await handleMailEvent(readSesEvent(event), 'ses');
    }
    res.status(200).end();
  } catch (e: any) {
    if (e instanceof InvalidSnsMessage || e instanceof SyntaxError) { res.status(403).end(); return; }
    console.error('[email/ses] webhook failed', e);
    res.status(500).end();
  }
});

function brevoAllowed(req: Request): boolean {
  const token = process.env.BREVO_WEBHOOK_TOKEN || '';
  if (token.length < 24) return false; // not configured, or too easy to guess
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(String(req.headers.authorization || '')), hash(`Bearer ${token}`));
}

router.post('/brevo', raw, async (req: Request, res: Response) => {
  if (!brevoAllowed(req)) { res.status(403).end(); return; }
  const data = parse(body(req));
  if (!data) { res.status(400).end(); return; }
  try {
    for (const e of Array.isArray(data) ? data : [data]) await handleMailEvent(readBrevoEvent(e), 'brevo');
    res.status(200).end();
  } catch (e) {
    console.error('[email/brevo] webhook failed', e);
    res.status(500).end();
  }
});

export default router;
