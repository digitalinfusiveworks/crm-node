import { Request, Response } from 'express';
import PaymentWebhookEvent from '../models/PaymentWebhookEvent';
import { isGatewayCode, GatewayCode } from '../config/payments';
import { getAdapter } from '../services/payments/gatewayRegistry';
import { resolveContext } from '../services/payments/credentials';
import { sha256Hex } from '../services/payments/http';
import { sanitizeEvents, kickWebhookQueue } from '../services/payments/webhookQueue';

/**
 * POST /api/webhooks/payments/:gateway  (and the legacy POST /api/webhooks/razorpay)
 *
 * Mounted with express.raw() BEFORE the global express.json() in index.ts —
 * signatures are computed over the exact bytes.
 *
 * Flow (BILLING_V2_PLAN.md §8): verify the signature → normalise → insert a
 * `received` PaymentWebhookEvent (a duplicate event id is acknowledged and
 * dropped) → 200 at once. The webhook worker (services/payments/webhookQueue.ts)
 * processes it with a lease and retries. Only our normalised event is stored,
 * never the raw body. Nothing about the payload is logged.
 */
function headerMap(req: Request): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) out[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
  return out;
}

export async function receiveWebhook(gateway: GatewayCode, raw: Buffer, headers: Record<string, string | undefined>): Promise<{ status: number; body: Record<string, unknown> }> {
  let parsed;
  try {
    parsed = getAdapter(gateway).parseWebhook(raw, headers);
  } catch {
    return { status: 400, body: { message: 'Invalid JSON' } };
  }
  const eventId = parsed.eventId || sha256Hex(raw);
  const relevant = parsed.events.some((e) => e.type !== 'ignored');
  try {
    await PaymentWebhookEvent.create({
      gateway, eventId, event: parsed.rawType || 'unknown',
      status: relevant ? 'received' : 'ignored',
      processedAt: relevant ? undefined : new Date(),
      normalized: sanitizeEvents(parsed.events),
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return { status: 200, body: { ok: true, duplicate: true } };
    throw err; // our DB is down — 500 so the gateway redelivers
  }
  if (relevant) kickWebhookQueue();
  return { status: 200, body: { ok: true } };
}

async function handle(gateway: GatewayCode, req: Request, res: Response): Promise<void> {
  const raw = req.body as Buffer;
  if (!Buffer.isBuffer(raw) || !raw.length) { res.status(400).json({ message: 'Empty body' }); return; }
  const headers = headerMap(req);
  let ok = false;
  try {
    ok = await getAdapter(gateway).verifyWebhook(resolveContext(gateway), raw, headers);
  } catch (err) {
    console.error(`[payment-webhook] ${gateway} signature check errored`, (err as Error).message);
    res.status(500).json({ message: 'Could not verify signature' }); // gateway will retry
    return;
  }
  if (!ok) {
    console.warn(`[payment-webhook] ${gateway} invalid signature`);
    res.status(400).json({ message: 'Invalid signature' });
    return;
  }
  try {
    const result = await receiveWebhook(gateway, raw, headers);
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error(`[payment-webhook] ${gateway} could not be queued`, (err as Error).message);
    res.status(500).json({ message: 'Could not store event' });
  }
}

export async function paymentWebhook(req: Request, res: Response): Promise<void> {
  const gateway = String(req.params.gateway || '');
  if (!isGatewayCode(gateway) || gateway === 'manual') { res.status(404).json({ message: 'Unknown gateway' }); return; }
  await handle(gateway, req, res);
}

/** Legacy URL already configured in the Razorpay dashboard; the documented one is /api/webhooks/razorpay too (business doc). */
export async function razorpayLegacyWebhook(req: Request, res: Response): Promise<void> {
  await handle('razorpay', req, res);
}

/**
 * Reserved for workspace-owned gateway accounts (owner → client payments).
 * Not built: always 404 so nothing can post money into a workspace yet.
 */
export async function workspaceAccountWebhook(_req: Request, res: Response): Promise<void> {
  res.status(404).json({ message: 'Not available' });
}
