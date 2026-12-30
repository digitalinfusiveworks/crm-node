import mongoose from 'mongoose';
import MarketingConnection, { IMarketingConnection } from '../../models/MarketingConnection';
import MarketingMessage from '../../models/MarketingMessage';
import MarketingWebhookEvent, { IMarketingWebhookEvent } from '../../models/MarketingWebhookEvent';
import MarketingWhatsAppTemplate from '../../models/MarketingWhatsAppTemplate';
import MarketingConversation from '../../models/MarketingConversation';
import { MarketingError } from './errors';
import { enqueueEvent } from './automationService';
import { ingestComment, ingestMessage } from './inboxService';
import { onWhatsAppInbound, onWhatsAppStatus } from '../automation/inbound';
import { NormalizedEvent, eventKeyFor, normalizeMetaWebhook, verifyChallenge, verifyMetaSignature } from './webhookSignature';
import { applyDeliveryStatus, handleInboundWhatsApp } from './whatsappService';
import { backoffMs } from './retryRules';
import { redactSecrets } from './tokenCrypto';
import { logEvent } from './log';

/**
 * Webhooks (handover §6.3): verify → persist → acknowledge → process later.
 *
 *   ingest   verifies the signature over the RAW bytes, normalises, stores one row per event under a
 *            unique key (a re-delivery is dropped) — and returns, fast. No tenant id is read from the
 *            payload; the owning workspace is looked up from the provider account id at processing time.
 *   process  a worker claims rows with a lease and applies them; failures back off, then dead-letter.
 *
 * The raw body is never stored (it carries names and phone numbers).
 */
export const MAX_WEBHOOK_ATTEMPTS = 10;

export function handleVerification(query: Record<string, any>): string | null {
  const token = process.env.META_WEBHOOK_VERIFY_TOKEN || process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  return verifyChallenge(query, token);
}

const providerOf = (e: NormalizedEvent): string => ('provider' in e ? e.provider : 'whatsapp');

export async function ingestMetaWebhook(raw: Buffer, signatureHeader: string | undefined): Promise<{ received: number; duplicates: number }> {
  if (!verifyMetaSignature(raw, signatureHeader, process.env.META_APP_SECRET)) throw new MarketingError('WEBHOOK_SIGNATURE_INVALID', 'Invalid signature.');
  let payload: any;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { throw new MarketingError('VALIDATION_ERROR', 'Body is not JSON.'); }
  const events = normalizeMetaWebhook(payload);
  let received = 0, duplicates = 0;
  for (const e of events) {
    const provider = providerOf(e);
    try { await MarketingWebhookEvent.create({ provider, eventKey: eventKeyFor(provider, e), objectType: e.kind, normalized: [e] }); received++; }
    catch (err: any) { if (err?.code === 11000) duplicates++; else throw err; } // anything else → 500 → the provider retries the whole delivery
  }
  return { received, duplicates };
}

const LIVE: Array<IMarketingConnection['status']> = ['connected', 'needs_reauth', 'limited'];

async function connectionsFor(provider: IMarketingConnection['provider'], accountId: string): Promise<IMarketingConnection[]> {
  return MarketingConnection.find({ provider, providerAccountId: accountId, status: { $in: LIVE } });
}

/** Apply one normalised event. Returns 'ignored' for events that are valid but need no action. */
export async function applyEvent(e: NormalizedEvent): Promise<'processed' | 'ignored'> {
  switch (e.kind) {
    case 'message_echo': return 'ignored'; // our own outgoing message coming back — never an inbound event
    case 'message_in': {
      const conns = await connectionsFor(e.provider, e.providerAccountId);
      if (!conns.length) return 'ignored';
      for (const conn of conns) {
        const r = await ingestMessage(conn, { providerUserId: e.senderId, providerMessageId: e.providerMessageId, text: e.text, at: e.at, name: e.senderName });
        if (!r) continue;
        const first = (await MarketingMessage.countDocuments({ conversationId: r.conversation._id })) === 1;
        const base = { provider: e.provider, providerAccountId: e.providerAccountId, authorId: e.senderId, connectionId: String(conn._id), eventId: e.providerMessageId, text: e.text, contactKey: e.senderId, conversationId: String(r.conversation._id) };
        if (first) await enqueueEvent(String(conn.workspaceId), { ...base, kind: 'new_conversation' });
        await enqueueEvent(String(conn.workspaceId), { ...base, kind: 'message' });
      }
      return 'processed';
    }
    case 'comment': {
      const conns = await connectionsFor(e.provider, e.providerAccountId);
      if (!conns.length) return 'ignored';
      // A comment written by our own account (including an automated reply) is never ingested as a customer comment.
      if (e.authorId && e.authorId === e.providerAccountId) return 'ignored';
      for (const conn of conns) {
        const c = await ingestComment(conn, e);
        if (c) await enqueueEvent(String(conn.workspaceId), { kind: 'comment', provider: e.provider, providerAccountId: e.providerAccountId, authorId: e.authorId, authorName: e.authorName, connectionId: String(conn._id), eventId: e.providerCommentId, text: e.text, contactKey: e.authorId, commentId: String(c._id), providerPostId: e.providerPostId });
      }
      return 'processed';
    }
    case 'wa_message_in': {
      const conns = await MarketingConnection.find({ provider: 'whatsapp', 'metadata.phoneNumberId': e.phoneNumberId, status: { $in: LIVE } });
      if (!conns.length) return 'ignored';
      for (const conn of conns) {
        const ws = String(conn.workspaceId);
        const r = await ingestMessage(conn, { providerUserId: e.from, providerMessageId: e.providerMessageId, text: e.text, at: e.at, name: e.name, phoneKey: e.from, type: e.messageType === 'text' ? 'text' : 'other' });
        if (!r) continue;
        const wa = await handleInboundWhatsApp(ws, { phoneKey: e.from, text: e.text, providerMessageId: e.providerMessageId, at: e.at, connectionId: conn._id as any });
        // CRM Automation: a reply to one of its messages (never lets an automation problem fail the webhook).
        await onWhatsAppInbound(ws, { phoneKey: e.from, text: e.text, providerMessageId: e.providerMessageId, at: e.at }).catch((err) => console.error('[automation] inbound hook failed', err));
        if (wa.optedOut) continue; // someone who just said STOP must not start a marketing automation
        const first = (await MarketingMessage.countDocuments({ conversationId: r.conversation._id })) === 1;
        const base = { provider: 'whatsapp', providerAccountId: e.phoneNumberId, authorId: e.from, connectionId: String(conn._id), eventId: e.providerMessageId, text: e.text, authorName: e.name, contactKey: e.from, conversationId: String(r.conversation._id) };
        if (first) await enqueueEvent(ws, { ...base, kind: 'new_conversation' });
        await enqueueEvent(ws, { ...base, kind: 'message' });
        if (wa.credited) await enqueueEvent(ws, { ...base, kind: 'wa_reply' });
      }
      return 'processed';
    }
    case 'wa_status': {
      const conns = await MarketingConnection.find({ provider: 'whatsapp', 'metadata.phoneNumberId': e.phoneNumberId, status: { $in: LIVE } });
      let touched = false;
      for (const conn of conns) {
        const ws = String(conn.workspaceId);
        if (await applyDeliveryStatus(ws, e.providerMessageId, e.status, e.at, e.errorCode)) touched = true;
        if (await onWhatsAppStatus(ws, e.providerMessageId, e.status, e.at, e.errorCode).catch(() => false)) touched = true;
        const set: Record<string, any> = e.status === 'failed' ? { status: 'failed', errorCode: e.errorCode ? `WA_${e.errorCode}` : 'DELIVERY_FAILED' } : { status: e.status, [`${e.status}At`]: e.at };
        const order = ['queued', 'sent', 'delivered', 'read'];
        const m = await MarketingMessage.findOne({ workspaceId: ws, connectionId: conn._id, providerMessageId: e.providerMessageId, direction: 'out' }).select('status').lean();
        if (m && (e.status === 'failed' || order.indexOf(e.status) > order.indexOf(m.status))) { await MarketingMessage.updateOne({ _id: (m as any)._id }, { $set: set }); touched = true; }
      }
      return touched ? 'processed' : 'ignored';
    }
    case 'wa_template_status': {
      const conns = await MarketingConnection.find({ provider: 'whatsapp', 'metadata.wabaId': e.wabaId, status: { $in: LIVE } }).select('_id').lean();
      if (!conns.length) return 'ignored';
      const r = await MarketingWhatsAppTemplate.updateMany({ connectionId: { $in: conns.map((c) => c._id) }, providerTemplateId: e.templateId }, { $set: { status: e.status, rejectedReason: e.reason ?? null, syncedAt: new Date() } });
      return r.matchedCount ? 'processed' : 'ignored';
    }
    default: return 'ignored'; // an event kind we do not know (a newer payload shape) is not an error
  }
}

export async function claimWebhookEvent(now = new Date()): Promise<IMarketingWebhookEvent | null> {
  return MarketingWebhookEvent.findOneAndUpdate(
    { $or: [{ status: { $in: ['received', 'failed'] }, nextAttemptAt: { $lte: now } }, { status: 'processing', leaseUntil: { $lte: now } }] },
    { $set: { status: 'processing', leaseUntil: new Date(now.getTime() + 2 * 60_000) }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, returnDocument: 'after' },
  );
}

export async function processWebhookEvents(limit = 50): Promise<number> {
  let n = 0;
  while (n < limit) {
    const row = await claimWebhookEvent();
    if (!row) break;
    n++;
    try {
      const outcomes = [];
      for (const ev of row.normalized as NormalizedEvent[]) outcomes.push(await applyEvent(revive(ev)));
      await MarketingWebhookEvent.updateOne({ _id: row._id }, { $set: { status: outcomes.every((o) => o === 'ignored') ? 'ignored' : 'processed', processedAt: new Date(), leaseUntil: null, lastError: null } });
    } catch (err: any) {
      const dead = row.attempts >= MAX_WEBHOOK_ATTEMPTS;
      await MarketingWebhookEvent.updateOne({ _id: row._id }, { $set: { status: dead ? 'dead' : 'failed', leaseUntil: null, lastError: redactSecrets(err?.message).slice(0, 300), nextAttemptAt: new Date(Date.now() + backoffMs(row.attempts, { baseMs: 60_000, capMs: 3_600_000 })) } });
      if (dead) logEvent('error', 'webhook.dead_letter', { eventId: String(row._id), kind: row.objectType, provider: row.provider, attempts: row.attempts });
    }
  }
  return n;
}

/** Dates survive Mongo as Date, but a replayed row might carry ISO strings. */
function revive(e: any): NormalizedEvent { if (e && typeof e.at === 'string') e.at = new Date(e.at); return e; }

/**
 * Webhook events are stored before they are routed, so they carry no workspace. What ties one to a workspace is the account
 * it names: a Meta page / Instagram id, a WhatsApp phone-number id, or a WhatsApp business-account id. Health and replay are
 * scoped through the CALLER'S OWN connections, so one workspace can neither see another's traffic nor re-queue its events.
 */
export async function eventScope(workspaceId: string): Promise<Record<string, any>> {
  // A missing id must NEVER widen the scope to every tenant (Mongoose would drop an undefined filter key and match everything).
  if (!workspaceId || !mongoose.isValidObjectId(workspaceId)) throw new Error('eventScope needs a valid workspace id');
  const conns = await MarketingConnection.find({ workspaceId, status: { $ne: 'disconnected' } }).select('providerAccountId metadata.phoneNumberId metadata.wabaId').lean();
  const accounts = conns.map((c: any) => c.providerAccountId).filter(Boolean);
  const phones = conns.map((c: any) => c.metadata?.phoneNumberId).filter(Boolean);
  const wabas = conns.map((c: any) => c.metadata?.wabaId).filter(Boolean);
  return { $or: [{ 'normalized.providerAccountId': { $in: accounts } }, { 'normalized.phoneNumberId': { $in: phones } }, { 'normalized.wabaId': { $in: wabas } }] };
}

export async function replayWebhookEvent(workspaceId: string, id: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(id)) return false;
  const r = await MarketingWebhookEvent.updateOne({ _id: id, status: { $in: ['dead', 'failed', 'ignored'] }, ...(await eventScope(workspaceId)) }, { $set: { status: 'received', attempts: 0, nextAttemptAt: new Date(), lastError: null } });
  return r.matchedCount > 0;
}

export async function webhookHealth(workspaceId: string) {
  const rows = await MarketingWebhookEvent.aggregate([{ $match: await eventScope(workspaceId) }, { $group: { _id: '$status', n: { $sum: 1 }, oldest: { $min: '$receivedAt' } } }]);
  const by = (s: string) => rows.find((r) => r._id === s);
  const oldestPending = [by('received'), by('failed')].map((r) => r?.oldest).filter(Boolean).sort()[0];
  return { received: by('received')?.n ?? 0, failed: by('failed')?.n ?? 0, dead: by('dead')?.n ?? 0, processed: by('processed')?.n ?? 0, lagSeconds: oldestPending ? Math.round((Date.now() - new Date(oldestPending as Date).getTime()) / 1000) : 0 };
}

export { MarketingConversation };
