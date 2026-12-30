import crypto from 'crypto';
import { cleanExternalText } from './validate';
import { safeEqual, sha256Hex } from './tokenCrypto';

/**
 * Webhook verification and normalisation (handover §6.3, §8).
 * Verification is over the EXACT raw bytes — re-serialising parsed JSON changes
 * whitespace and key order and breaks the HMAC, which is why the route is mounted
 * with express.raw() before any JSON parser.
 */

/** Meta signs the raw body with the APP SECRET: header `X-Hub-Signature-256: sha256=<hex>`. */
export function verifyMetaSignature(rawBody: Buffer | string, header: string | undefined, appSecret: string | undefined): boolean {
  if (!appSecret || !header) return false;
  const m = /^sha256=([a-f0-9]{64})$/i.exec(header.trim());
  if (!m) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqual(expected, m[1].toLowerCase());
}

/** Subscription handshake: GET ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=… */
export function verifyChallenge(query: Record<string, any>, expectedToken: string | undefined): string | null {
  if (!expectedToken) return null;
  if (query['hub.mode'] !== 'subscribe') return null;
  const token = String(query['hub.verify_token'] ?? '');
  if (!safeEqual(token, expectedToken)) return null;
  const challenge = String(query['hub.challenge'] ?? '');
  return /^[\w-]{1,200}$/.test(challenge) ? challenge : null;
}

// ── Normalised events ───────────────────────────────────────────────────────
export type NormalizedEvent =
  | { kind: 'message_in'; provider: 'facebook' | 'instagram'; providerAccountId: string; senderId: string; senderName?: string; providerMessageId: string; text: string; at: Date }
  | { kind: 'message_echo'; provider: 'facebook' | 'instagram'; providerAccountId: string; recipientId: string; providerMessageId: string; at: Date }
  | { kind: 'comment'; provider: 'facebook' | 'instagram'; providerAccountId: string; providerCommentId: string; providerPostId: string; authorId: string; authorName: string; text: string; parentId?: string; at: Date }
  | { kind: 'wa_message_in'; phoneNumberId: string; from: string; name?: string; providerMessageId: string; text: string; messageType: string; at: Date }
  | { kind: 'wa_status'; phoneNumberId: string; providerMessageId: string; recipientId: string; status: 'sent' | 'delivered' | 'read' | 'failed'; at: Date; errorCode?: string }
  | { kind: 'wa_template_status'; wabaId: string; templateId: string; name: string; language: string; status: string; reason?: string };

const secs = (t: unknown): Date => {
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? new Date(n > 1e12 ? n : n * 1000) : new Date();
};

export function normalizeMetaWebhook(payload: any): NormalizedEvent[] {
  const out: NormalizedEvent[] = [];
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.entry)) return out;
  const object = String(payload.object || '');

  for (const entry of payload.entry) {
    const entryId = String(entry?.id ?? '');
    if (object === 'page' || object === 'instagram') {
      const provider = object === 'page' ? 'facebook' : 'instagram';
      for (const m of Array.isArray(entry.messaging) ? entry.messaging : []) {
        const mid = m?.message?.mid;
        if (!mid) continue; // delivery/read receipts and postbacks are not conversations
        if (m.message.is_echo) {
          out.push({ kind: 'message_echo', provider, providerAccountId: entryId, recipientId: String(m.recipient?.id ?? ''), providerMessageId: String(mid), at: secs(m.timestamp) });
          continue;
        }
        out.push({ kind: 'message_in', provider, providerAccountId: entryId, senderId: String(m.sender?.id ?? ''), providerMessageId: String(mid), text: cleanExternalText(m.message.text ?? (m.message.attachments ? '[attachment]' : '')), at: secs(m.timestamp) });
      }
      for (const ch of Array.isArray(entry.changes) ? entry.changes : []) {
        const v = ch?.value ?? {};
        if (object === 'page' && ch.field === 'feed' && v.item === 'comment' && v.verb === 'add' && v.comment_id) {
          out.push({ kind: 'comment', provider, providerAccountId: entryId, providerCommentId: String(v.comment_id), providerPostId: String(v.post_id ?? ''), authorId: String(v.from?.id ?? ''), authorName: cleanExternalText(v.from?.name ?? '', 200), text: cleanExternalText(v.message ?? ''), parentId: v.parent_id ? String(v.parent_id) : undefined, at: secs(v.created_time) });
        }
        if (object === 'instagram' && ch.field === 'comments' && v.id) {
          out.push({ kind: 'comment', provider, providerAccountId: entryId, providerCommentId: String(v.id), providerPostId: String(v.media?.id ?? ''), authorId: String(v.from?.id ?? ''), authorName: cleanExternalText(v.from?.username ?? '', 200), text: cleanExternalText(v.text ?? ''), parentId: v.parent_id ? String(v.parent_id) : undefined, at: new Date() });
        }
      }
    } else if (object === 'whatsapp_business_account') {
      for (const ch of Array.isArray(entry.changes) ? entry.changes : []) {
        const v = ch?.value ?? {};
        if (ch.field === 'messages') {
          const phoneNumberId = String(v.metadata?.phone_number_id ?? '');
          const names = new Map<string, string>((Array.isArray(v.contacts) ? v.contacts : []).map((c: any) => [String(c.wa_id), cleanExternalText(c.profile?.name ?? '', 200)]));
          for (const msg of Array.isArray(v.messages) ? v.messages : []) {
            if (!msg?.id || !msg?.from) continue;
            const text = msg.type === 'text' ? msg.text?.body : msg.type === 'button' ? msg.button?.text : msg.type === 'interactive' ? (msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title) : `[${msg.type}]`;
            out.push({ kind: 'wa_message_in', phoneNumberId, from: String(msg.from), name: names.get(String(msg.from)), providerMessageId: String(msg.id), text: cleanExternalText(text ?? ''), messageType: String(msg.type || 'text'), at: secs(msg.timestamp) });
          }
          for (const st of Array.isArray(v.statuses) ? v.statuses : []) {
            const status = String(st?.status);
            if (!st?.id || !['sent', 'delivered', 'read', 'failed'].includes(status)) continue;
            out.push({ kind: 'wa_status', phoneNumberId, providerMessageId: String(st.id), recipientId: String(st.recipient_id ?? ''), status: status as any, at: secs(st.timestamp), errorCode: st.errors?.[0]?.code !== undefined ? String(st.errors[0].code) : undefined });
          }
        } else if (ch.field === 'message_template_status_update') {
          out.push({ kind: 'wa_template_status', wabaId: entryId, templateId: String(v.message_template_id ?? ''), name: String(v.message_template_name ?? ''), language: String(v.message_template_language ?? ''), status: String(v.event ?? '').toUpperCase(), reason: v.reason ? cleanExternalText(String(v.reason), 300) : undefined });
        }
      }
    }
  }
  return out;
}

/**
 * Identity of one delivery. Providers retry a delivery with the same body, so
 * hashing the NORMALISED content gives the same key every time — the unique index
 * on (provider, eventKey) then drops the duplicate. Status events include the
 * status, because "sent" and "delivered" for one message are different facts.
 */
export function eventKeyFor(provider: string, e: NormalizedEvent): string {
  switch (e.kind) {
    case 'message_in': case 'message_echo': case 'wa_message_in': return sha256Hex(`${provider}:msg:${e.providerMessageId}`);
    case 'comment': return sha256Hex(`${provider}:comment:${e.providerCommentId}`);
    case 'wa_status': return sha256Hex(`${provider}:status:${e.providerMessageId}:${e.status}`);
    case 'wa_template_status': return sha256Hex(`${provider}:tpl:${e.templateId}:${e.status}`);
  }
}
