import express, { Request, Response } from 'express';
import { addUnsubscribe } from '../services/emailFeedback';
import { rateLimit } from '../middleware/rateLimit';
import { escapeHtml, verifyUnsub } from '../services/automation/rules';

/**
 * Public email unsubscribe — /api/public/automation/unsubscribe
 *  GET  shows a confirmation page (a mail scanner opening the link must NOT unsubscribe anyone)
 *  POST performs it (also what Gmail, Yahoo and Outlook call for their own Unsubscribe button)
 * The link carries a signed token; nothing about the workspace or contact is exposed.
 */
const router = express.Router();
/**
 * Mail providers send many people's one-click requests from the same few servers, so a genuine link is counted by the
 * link, not by the caller's address. Anything unsigned (someone guessing) is still counted by address.
 */
const limitKey = (req: Request): string => {
  const token = String(req.query.t || '');
  return verifyUnsub(token, secret()) ? `t:${token.split('.')[1]}` : `ip:${req.ip || 'unknown'}`;
};
const limiter = rateLimit({ windowMs: 60_000, max: 30, key: limitKey, name: 'crm-automation-unsub', code: 'RATE_LIMITED', message: 'Too many requests.' });
const secret = () => String(process.env.JWT_SECRET || 'dev-secret');
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;background:#f6f7fb;margin:0;display:grid;place-items:center;min-height:100vh}main{background:#fff;border:1px solid #e9e8f4;border-radius:14px;padding:32px;max-width:420px;box-shadow:0 8px 28px rgba(35,29,79,.06)}h1{font-size:20px;margin:0 0 12px}p{color:#555;line-height:1.5}button{background:#7055f5;color:#fff;border:0;border-radius:10px;padding:11px 18px;font-weight:700;cursor:pointer}</style></head><body><main>${body}</main></body></html>`;

router.get('/unsubscribe', limiter, (req: Request, res: Response) => {
  const t = verifyUnsub(String(req.query.t || ''), secret());
  res.set('Cache-Control', 'no-store').type('html');
  if (!t) { res.status(400).send(page('Link not valid', '<h1>This link is not valid</h1><p>It may have been copied incorrectly. Use the link in the original email.</p>')); return; }
  res.send(page('Unsubscribe', `<h1>Unsubscribe</h1><p>Stop receiving emails from this sender at <b>${escapeHtml(t.e)}</b>?</p><form method="post" action="?t=${encodeURIComponent(String(req.query.t))}"><button type="submit">Yes, unsubscribe me</button></form>`));
});

router.post('/unsubscribe', limiter, async (req: Request, res: Response) => {
  const t = verifyUnsub(String(req.query.t || ''), secret());
  res.set('Cache-Control', 'no-store').type('html');
  if (!t) { res.status(400).send(page('Link not valid', '<h1>This link is not valid</h1>')); return; }
  try {
    await addUnsubscribe({ workspaceId: t.w, channel: 'email', address: t.e }, { source: 'unsubscribe link', leadId: t.l || null });
    res.send(page('Unsubscribed', `<h1>You are unsubscribed</h1><p><b>${escapeHtml(t.e)}</b> will no longer receive these emails.</p>`));
  } catch (e) { console.error('[automation/unsubscribe]', e); res.status(500).send(page('Error', '<h1>Something went wrong</h1><p>Please try again.</p>')); }
});

export default router;
