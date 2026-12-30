import mongoose from 'mongoose';
import Lead from '../../models/Lead';
import MarketingAttribution from '../../models/MarketingAttribution';
import MarketingComment, { IMarketingComment } from '../../models/MarketingComment';
import MarketingConnection, { IMarketingConnection } from '../../models/MarketingConnection';
import MarketingContact from '../../models/MarketingContact';
import MarketingConversation, { IMarketingConversation } from '../../models/MarketingConversation';
import MarketingMessage, { IMarketingMessage } from '../../models/MarketingMessage';
import TeamMember from '../../models/TeamMember';
import { DEFAULT_LEAD_STATUS } from '../../constants/leadOptions';
import { createActivityNotification } from '../notificationService';
import { AuditCtx, recordAudit } from './auditService';
import { adapterContext, markNeedsReauth } from './connectionService';
import { sessionWindow } from './consentRules';
import { MarketingError, fail, notFound } from './errors';
import { afterCursor, pageOf } from './http';
import { ProviderHttpError } from './providers/types';
import { effectiveCapabilities, getAdapter, getWhatsAppAdapter } from './providers/registry';
import { classifyProviderFailure } from './retryRules';
import { getSettings } from './settingsService';
import { cleanExternalText, escapeRegex, oneOf, str, strArr } from './validate';
import { InsufficientCreditsError, withCredits } from '../usageCreditService';

/**
 * Social inbox + comments. Inbound content is untrusted third-party text: it is stripped of
 * control characters and length-capped on the way in, stored once (a unique index on the
 * provider's message id makes a re-delivered webhook a no-op), and only ever rendered as text.
 */
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const preview = (t: string) => cleanExternalText(t, 400).replace(/\s+/g, ' ').slice(0, 140);

export async function upsertConversation(conn: IMarketingConnection, p: { providerConversationId: string; providerUserId: string; name?: string; handle?: string | null; phoneKey?: string | null }): Promise<IMarketingConversation> {
  const contact = p.phoneKey ? await MarketingContact.findOne({ workspaceId: conn.workspaceId, phoneKey: p.phoneKey }).select('_id leadId name').lean() : null;
  const display = cleanExternalText(p.name || contact?.name || p.handle || `Customer …${p.providerUserId.slice(-4)}`, 120);
  return (await MarketingConversation.findOneAndUpdate(
    { workspaceId: conn.workspaceId, connectionId: conn._id, providerConversationId: p.providerConversationId },
    { $setOnInsert: { workspaceId: conn.workspaceId, connectionId: conn._id, provider: conn.provider, providerConversationId: p.providerConversationId, internalStatus: 'open', unreadCount: 0, lastMessageAt: new Date(), participant: { providerUserId: p.providerUserId, name: display, handle: p.handle ?? null, phoneKey: p.phoneKey ?? null }, contactId: contact?._id ?? null, leadId: (contact as any)?.leadId ?? null } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  )) as IMarketingConversation;
}

/** Returns null when this exact provider message was already stored (a re-delivered webhook). */
export async function ingestMessage(conn: IMarketingConnection, p: { providerUserId: string; providerMessageId: string; text: string; at: Date; name?: string; handle?: string | null; phoneKey?: string | null; type?: string }): Promise<{ conversation: IMarketingConversation; message: IMarketingMessage } | null> {
  const convo = await upsertConversation(conn, { providerConversationId: p.providerUserId, providerUserId: p.providerUserId, name: p.name, handle: p.handle, phoneKey: p.phoneKey });
  let message: IMarketingMessage;
  try {
    message = await MarketingMessage.create({ workspaceId: conn.workspaceId, conversationId: convo._id, connectionId: conn._id, providerMessageId: p.providerMessageId, direction: 'in', type: (p.type as any) || 'text', text: cleanExternalText(p.text, 8000), status: 'received', receivedAt: p.at });
  } catch (e: any) { if (e?.code === 11000) return null; throw e; }
  // Counters move only after the message is stored, so a duplicate can never double-count unread.
  const updated = await MarketingConversation.findOneAndUpdate({ _id: convo._id }, [{ $set: {
    // A brand-new conversation starts with lastMessageAt = now and an empty preview, and the provider's timestamp for its first
    // message is (nearly) always a little EARLIER than now — so "is this newer?" alone would drop the first message's preview and
    // time. A conversation with no preview yet therefore always takes this message; after that, only a newer message wins.
    lastMessageAt: { $cond: [{ $or: [{ $eq: ['$lastMessagePreview', ''] }, { $gt: [p.at, '$lastMessageAt'] }] }, p.at, '$lastMessageAt'] }, lastMessagePreview: { $cond: [{ $or: [{ $eq: ['$lastMessagePreview', ''] }, { $gte: [p.at, '$lastMessageAt'] }] }, preview(p.text), '$lastMessagePreview'] },
    lastMessageDirection: 'in', lastInboundAt: { $cond: [{ $gt: [p.at, { $ifNull: ['$lastInboundAt', new Date(0)] }] }, p.at, '$lastInboundAt'] },
    unreadCount: { $add: ['$unreadCount', 1] }, internalStatus: { $cond: [{ $eq: ['$internalStatus', 'resolved'] }, 'open', '$internalStatus'] },
  } }], { returnDocument: 'after', updatePipeline: true });
  return { conversation: (updated ?? convo) as IMarketingConversation, message };
}

export async function ingestComment(conn: IMarketingConnection, p: { providerCommentId: string; providerPostId: string; authorId: string; authorName: string; text: string; at: Date; parentId?: string }): Promise<IMarketingComment | null> {
  try {
    return await MarketingComment.create({ workspaceId: conn.workspaceId, connectionId: conn._id, provider: conn.provider, providerCommentId: p.providerCommentId, providerPostId: p.providerPostId, author: { id: p.authorId, name: cleanExternalText(p.authorName, 120) || 'Someone' }, body: cleanExternalText(p.text, 4000), commentedAt: p.at, tags: p.parentId ? ['reply'] : [] });
  } catch (e: any) { if (e?.code === 11000) return null; throw e; }
}

// ── Reading ─────────────────────────────────────────────────────────────────
export async function listConversations(workspaceId: string, userId: string, f: { status?: string; connectionId?: string; assignee?: string; unread?: boolean; q?: string; cursor?: unknown; limit: number }) {
  const q: Record<string, any> = { workspaceId };
  if (f.status && ['open', 'pending', 'resolved'].includes(f.status)) q.internalStatus = f.status;
  if (f.connectionId && mongoose.isValidObjectId(f.connectionId)) q.connectionId = f.connectionId;
  if (f.assignee === 'me') q.assignedTo = userId; else if (f.assignee === 'unassigned') q.assignedTo = null; else if (f.assignee && mongoose.isValidObjectId(f.assignee)) q.assignedTo = f.assignee;
  if (f.unread) q.unreadCount = { $gt: 0 };
  if (f.q?.trim()) { const re = new RegExp(escapeRegex(f.q.trim().slice(0, 80)), 'i'); q.$and = [{ $or: [{ 'participant.name': re }, { 'participant.handle': re }, { lastMessagePreview: re }, { labels: re }] }]; }
  Object.assign(q, afterCursor(f.cursor, 'lastMessageAt'));
  const rows = await MarketingConversation.find(q).sort({ lastMessageAt: -1, _id: -1 }).limit(f.limit + 1);
  const page = pageOf(rows as any[], f.limit, 'lastMessageAt');
  const conns = await MarketingConnection.find({ workspaceId, _id: { $in: page.items.map((c: any) => c.connectionId) } }).select('provider displayName status sandbox scopes').lean();
  const cmap = new Map(conns.map((c: any) => [String(c._id), c]));
  const settings = await getSettings(workspaceId);
  return { items: page.items.map((c: any) => publicConversation(c, cmap.get(String(c.connectionId)), settings.pausedProviders)), nextCursor: page.nextCursor };
}

export function publicConversation(c: IMarketingConversation, conn: any, paused: string[] = []) {
  const win = sessionWindow(c.lastInboundAt);
  const caps = conn ? effectiveCapabilities({ provider: conn.provider, scopes: conn.scopes ?? [], status: conn.status }, { pausedProviders: paused }) : [];
  const canSend = caps.includes('send_reply');
  return {
    id: String(c._id), connectionId: String(c.connectionId), provider: c.provider, accountName: conn?.displayName ?? 'Disconnected account', sandbox: !!conn?.sandbox,
    participant: { name: c.participant.name, handle: c.participant.handle ?? null, hasPhone: !!c.participant.phoneKey }, contactId: c.contactId ? String(c.contactId) : null, leadId: c.leadId ? String(c.leadId) : null,
    assignedTo: c.assignedTo ? String(c.assignedTo) : null, status: c.internalStatus, labels: c.labels, unreadCount: c.unreadCount, lastMessageAt: c.lastMessageAt, lastMessagePreview: c.lastMessagePreview, lastMessageDirection: c.lastMessageDirection ?? null,
    reply: { supported: canSend, windowOpen: win.open, windowClosesAt: win.closesAt, reason: !canSend ? 'Replies are not available through this platform connection.' : !win.open ? 'The 24-hour reply window has closed. The customer needs to message again.' : null },
    notes: (c.notes ?? []).map((n) => ({ id: String(n._id), text: n.text, authorName: n.authorName, createdAt: n.createdAt })),
  };
}

export async function loadConversation(workspaceId: string, id: string): Promise<IMarketingConversation> {
  if (!mongoose.isValidObjectId(id)) return notFound('Conversation');
  return (await MarketingConversation.findOne({ _id: id, workspaceId })) ?? notFound('Conversation');
}

export async function listMessages(workspaceId: string, id: string, o: { cursor?: unknown; limit: number }) {
  await loadConversation(workspaceId, id);
  const rows = await MarketingMessage.find({ workspaceId, conversationId: id, ...afterCursor(o.cursor, 'createdAt') }).sort({ createdAt: -1, _id: -1 }).limit(o.limit + 1);
  const page = pageOf(rows as any[], o.limit, 'createdAt');
  return { items: page.items.map(publicMessage), nextCursor: page.nextCursor };
}
export const publicMessage = (m: IMarketingMessage) => ({ id: String(m._id), direction: m.direction, type: m.type, text: m.text, templateName: m.templateName ?? null, status: m.status, errorCode: m.errorCode ?? null, aiAssisted: m.aiAssisted, retryable: m.retryable === true, at: m.sentAt ?? m.receivedAt ?? m.createdAt });

export async function markRead(workspaceId: string, id: string): Promise<void> {
  await loadConversation(workspaceId, id);
  await MarketingConversation.updateOne({ _id: id, workspaceId }, { $set: { unreadCount: 0 } });
}

// ── Replying ────────────────────────────────────────────────────────────────
type Ready = Awaited<ReturnType<typeof adapterContext>>;

/**
 * Sends one already-recorded outbound message and records the outcome. Used by a first send and by a safe retry.
 * A failure is marked retryable ONLY when the platform certainly did not accept the message: a lost response or a 5xx
 * is "uncertain" (it may already have reached the customer) and is never repeated automatically.
 */
async function deliverMessage(ctx: AuditCtx, convo: IMarketingConversation, c: Ready, msg: IMarketingMessage, o: { origin?: 'person' | 'automation' }) {
  const text = msg.text;
  try {
    let providerMessageId: string | null;
    if (c.connection.provider === 'whatsapp') providerMessageId = (await withCredits(ctx.workspaceId, 'whatsappCredits', 1, () => getWhatsAppAdapter(false).sendText(c.ctx, { to: convo.participant.phoneKey || convo.participant.providerUserId, text }), { reference: `wa:reply:${msg._id}`, description: 'WhatsApp reply' })).providerMessageId || null;
    else providerMessageId = (await c.adapter.sendMessage!(c.ctx, { recipientId: convo.participant.providerUserId, text })).providerMessageId;
    const now = new Date();
    await MarketingMessage.updateOne({ _id: msg._id }, { $set: { status: 'sent', retryable: false, sentAt: now, providerMessageId: providerMessageId ?? undefined } });
    await MarketingConversation.updateOne({ _id: convo._id }, { $set: { lastMessageAt: now, lastMessagePreview: preview(text), lastMessageDirection: 'out', unreadCount: 0, ...(convo.firstResponseAt ? {} : { firstResponseAt: now }), ...(convo.internalStatus === 'open' ? { internalStatus: 'pending' } : {}) } });
    if (o.origin !== 'automation') await recordAudit(ctx, 'inbox.reply_sent', 'conversation', convo._id, { provider: convo.provider, aiAssisted: msg.aiAssisted === true });
    return { message: publicMessage((await MarketingMessage.findById(msg._id))!) };
  } catch (e: any) {
    const k = e instanceof ProviderHttpError ? classifyProviderFailure({ ...e.failure, idempotentCall: false }) : null;
    await MarketingMessage.updateOne({ _id: msg._id }, { $set: { status: 'failed', errorCode: k?.errorCode ?? 'INTERNAL_ERROR', retryable: !!k && k.retryable && k.failureClass !== 'uncertain' } });
    if (k && (k.failureClass === 'auth' || k.failureClass === 'permission')) await markNeedsReauth(convo.connectionId as any, k.safeMessage);
    if (e instanceof InsufficientCreditsError) throw new MarketingError('INSUFFICIENT_CREDITS', e.message, { resource: 'whatsappCredits' });
    if (k) throw new MarketingError(k.errorCode, k.safeMessage, k.retryAfterSeconds ? { retryAfterSeconds: k.retryAfterSeconds } : {});
    throw e;
  }
}

export async function sendReply(ctx: AuditCtx, id: string, raw: { text?: unknown; aiAssisted?: unknown }, o: { origin?: 'person' | 'automation' } = {}) {
  const convo = await loadConversation(ctx.workspaceId, id);
  const text = str(raw.text, 'text', { max: 2000, trim: true });
  const c = await adapterContext(ctx.workspaceId, convo.connectionId, { need: 'send_reply' }); // healthy + capable, now
  if (!sessionWindow(convo.lastInboundAt).open) return fail('MESSAGING_WINDOW_CLOSED', 'The 24-hour reply window has closed. The customer needs to message again, or use an approved WhatsApp template.', { closedAt: convo.lastInboundAt });
  const msg = await MarketingMessage.create({ workspaceId: ctx.workspaceId, conversationId: convo._id, connectionId: convo.connectionId, direction: 'out', type: 'text', text, status: 'queued', sentBy: ctx.actor?.id ?? null, sentByModel: ctx.actor?.model ?? null, aiAssisted: raw.aiAssisted === true });
  return deliverMessage(ctx, convo, c, msg, o);
}

/**
 * Retries a reply that FAILED and is safe to repeat. The claim is atomic (failed + retryable -> queued), so a double click
 * or two tabs can never send it twice; an uncertain failure is refused with an explanation instead of risking a duplicate.
 */
export async function retryMessage(ctx: AuditCtx, conversationId: string, messageId: string) {
  const convo = await loadConversation(ctx.workspaceId, conversationId);
  if (!mongoose.isValidObjectId(messageId)) return notFound('Message');
  const msg = await MarketingMessage.findOne({ _id: messageId, workspaceId: ctx.workspaceId, conversationId: convo._id, direction: 'out' });
  if (!msg) return notFound('Message');
  if (msg.status !== 'failed') return fail('INVALID_STATE', 'Only a message that failed to send can be retried.');
  if (!msg.retryable) return fail('INVALID_STATE', 'This message may already have reached the customer, so it is not retried automatically. Check the conversation on the platform, then send a new reply if needed.');
  const c = await adapterContext(ctx.workspaceId, convo.connectionId, { need: 'send_reply' });
  if (!sessionWindow(convo.lastInboundAt).open) return fail('MESSAGING_WINDOW_CLOSED', 'The 24-hour reply window has closed. The customer needs to message again, or use an approved WhatsApp template.');
  const claimed = await MarketingMessage.findOneAndUpdate({ _id: msg._id, status: 'failed', retryable: true }, { $set: { status: 'queued', retryable: false, errorCode: null } }, { returnDocument: 'after' });
  if (!claimed) return fail('INVALID_STATE', 'This message is already being retried.');
  return deliverMessage(ctx, convo, c, claimed, {});
}

// ── Triage ──────────────────────────────────────────────────────────────────
async function assertAssignable(workspaceId: string, assigneeId: string): Promise<'User' | 'TeamMember'> {
  if (assigneeId === workspaceId) return 'User';
  const m = await TeamMember.findOne({ _id: assigneeId, invitedBy: workspaceId, isDeleted: { $ne: true }, status: 'active' }).select('_id').lean();
  return m ? 'TeamMember' : fail('VALIDATION_ERROR', 'That person is not an active member of this workspace.', { field: 'assigneeId' });
}

export async function updateConversation(ctx: AuditCtx, id: string, raw: any) {
  const convo = await loadConversation(ctx.workspaceId, id);
  const set: Record<string, any> = {}; const changed: string[] = [];
  if (raw.status !== undefined) { set.internalStatus = oneOf(raw.status, ['open', 'pending', 'resolved'] as const, 'status'); changed.push('status'); }
  if (raw.labels !== undefined) { set.labels = [...new Set(strArr(raw.labels, 'labels', { max: 10, itemMax: 40 }))]; changed.push('labels'); }
  if (raw.assigneeId !== undefined) {
    if (raw.assigneeId === null || raw.assigneeId === '') { set.assignedTo = null; set.assignedToModel = null; }
    else { const aid = str(raw.assigneeId, 'assigneeId'); set.assignedToModel = await assertAssignable(ctx.workspaceId, aid); set.assignedTo = aid; }
    changed.push('assignee');
  }
  if (!changed.length) return fail('VALIDATION_ERROR', 'Nothing to update.');
  await MarketingConversation.updateOne({ _id: convo._id }, { $set: set });
  if (set.assignedTo && String(set.assignedTo) !== ctx.actor?.id) {
    await createActivityNotification({ workspaceId: ctx.workspaceId, actorId: ctx.actor?.id ?? null, baseRecipientIds: [String(set.assignedTo)], event: 'marketing_conversation_assigned', title: 'A conversation was assigned to you', message: `${convo.participant.name} (${convo.provider})`, link: '/dashboard/marketing/inbox' }).catch(() => null);
  }
  await recordAudit(ctx, 'inbox.conversation_updated', 'conversation', convo._id, { changed, ...(set.assignedTo !== undefined ? { assignedTo: set.assignedTo } : {}), ...(set.internalStatus ? { status: set.internalStatus } : {}) });
  const conn = await MarketingConnection.findById(convo.connectionId).select('provider displayName status sandbox scopes').lean();
  return publicConversation((await loadConversation(ctx.workspaceId, id)), conn, (await getSettings(ctx.workspaceId)).pausedProviders);
}

export async function addNote(ctx: AuditCtx, id: string, text: unknown, authorName: string) {
  const convo = await loadConversation(ctx.workspaceId, id);
  const note = { _id: new mongoose.Types.ObjectId(), authorId: oid(ctx.actor!.id), authorModel: ctx.actor!.model, authorName, text: str(text, 'text', { max: 2000 }), createdAt: new Date() };
  await MarketingConversation.updateOne({ _id: convo._id }, { $push: { notes: { $each: [note], $slice: -100 } } }); // internal only — never sent to the customer
  return { id: String(note._id), text: note.text, authorName, createdAt: note.createdAt };
}

// ── CRM link ────────────────────────────────────────────────────────────────
const LEAD_SOURCE: Record<string, string> = { instagram: 'Instagram', facebook: 'Facebook', whatsapp: 'WhatsApp', linkedin: 'LinkedIn', sandbox: 'Social Media' };

export async function createLeadFromConversation(ctx: AuditCtx, id: string) {
  const convo = await loadConversation(ctx.workspaceId, id);
  if (convo.leadId) { const l = await Lead.findOne({ _id: convo.leadId, workspaceId: ctx.workspaceId, isDeleted: false }).select('_id name').lean(); if (l) return { leadId: String(l._id), created: false, name: (l as any).name }; }
  const phoneKey = convo.participant.phoneKey ?? null;
  // Never create a second lead for someone who is already one: match on the same last-10-digits key the CRM uses.
  const existing = phoneKey ? await Lead.findOne({ workspaceId: ctx.workspaceId, isDeleted: false, mergedIntoLeadId: null, phoneKey: phoneKey.slice(-10) }) : null;
  const lead = existing ?? await Lead.create({
    workspaceId: ctx.workspaceId, name: convo.participant.name || 'Social lead', ...(phoneKey ? { phone: `+${phoneKey}`, whatsapp: `+${phoneKey}` } : {}),
    source: (LEAD_SOURCE[convo.provider] ?? 'Social Media') as any, status: DEFAULT_LEAD_STATUS as any, ownerId: ctx.actor!.id, ownerModel: ctx.actor!.model, assignedToId: ctx.actor!.id, assignedToModel: ctx.actor!.model,
    notes: `Started a ${convo.provider} conversation: "${convo.lastMessagePreview}"`.slice(0, 500), activity: [{ at: new Date(), text: `Created from a ${convo.provider} conversation (Marketing inbox)`, type: 'created' }],
  } as any);
  await MarketingConversation.updateOne({ _id: convo._id }, { $set: { leadId: lead._id } });
  if (convo.contactId) await MarketingContact.updateOne({ _id: convo.contactId, workspaceId: ctx.workspaceId }, { $set: { leadId: lead._id, lifecycle: 'lead' } });
  // Honest attribution: we can point at the conversation, so it is deterministic; there is no UTM here.
  await MarketingAttribution.updateOne({ workspaceId: ctx.workspaceId, leadId: lead._id }, { $setOnInsert: { workspaceId: ctx.workspaceId, leadId: lead._id, conversationId: convo._id, connectionId: convo.connectionId, provider: convo.provider, method: 'deterministic', utm: {}, occurredAt: new Date() } }, { upsert: true });
  await recordAudit(ctx, 'inbox.lead_created', 'conversation', convo._id, { leadId: String(lead._id), existed: !!existing });
  return { leadId: String(lead._id), created: !existing, name: (lead as any).name };
}

// ── Comments ────────────────────────────────────────────────────────────────
export async function listComments(workspaceId: string, f: { status?: string; connectionId?: string; assignee?: string; q?: string; cursor?: unknown; limit: number }, userId: string) {
  const q: Record<string, any> = { workspaceId };
  if (f.status && ['open', 'replied', 'resolved', 'ignored'].includes(f.status)) q.internalStatus = f.status;
  if (f.connectionId && mongoose.isValidObjectId(f.connectionId)) q.connectionId = f.connectionId;
  if (f.assignee === 'me') q.assignedTo = userId; else if (f.assignee === 'unassigned') q.assignedTo = null;
  if (f.q?.trim()) q.body = new RegExp(escapeRegex(f.q.trim().slice(0, 80)), 'i');
  Object.assign(q, afterCursor(f.cursor, 'commentedAt'));
  const rows = await MarketingComment.find(q).sort({ commentedAt: -1, _id: -1 }).limit(f.limit + 1);
  const page = pageOf(rows as any[], f.limit, 'commentedAt');
  const conns = await MarketingConnection.find({ workspaceId, _id: { $in: page.items.map((c: any) => c.connectionId) } }).select('provider displayName status scopes sandbox').lean();
  const cmap = new Map(conns.map((c: any) => [String(c._id), c]));
  const settings = await getSettings(workspaceId);
  return { items: page.items.map((c: any) => publicComment(c, cmap.get(String(c.connectionId)), settings.pausedProviders)), nextCursor: page.nextCursor };
}
export function publicComment(c: IMarketingComment, conn: any, paused: string[] = []) {
  const caps = conn ? effectiveCapabilities({ provider: conn.provider, scopes: conn.scopes ?? [], status: conn.status }, { pausedProviders: paused }) : [];
  return { id: String(c._id), connectionId: String(c.connectionId), provider: c.provider, accountName: conn?.displayName ?? 'Disconnected account', sandbox: !!conn?.sandbox, author: c.author, body: c.body, commentedAt: c.commentedAt, status: c.internalStatus, moderation: c.moderationStatus, sentiment: c.sentiment ?? null, tags: c.tags, assignedTo: c.assignedTo ? String(c.assignedTo) : null, replies: c.replies.map((r) => ({ text: r.text, status: r.status, at: r.sentAt, errorCode: r.errorCode ?? null })), can: { reply: caps.includes('reply_to_comment'), moderate: caps.includes('moderate_comments') } };
}
async function loadComment(workspaceId: string, id: string): Promise<IMarketingComment> {
  if (!mongoose.isValidObjectId(id)) return notFound('Comment');
  return (await MarketingComment.findOne({ _id: id, workspaceId })) ?? notFound('Comment');
}
export async function updateComment(ctx: AuditCtx, id: string, raw: any) {
  const c = await loadComment(ctx.workspaceId, id);
  const set: Record<string, any> = {};
  if (raw.status !== undefined) set.internalStatus = oneOf(raw.status, ['open', 'replied', 'resolved', 'ignored'] as const, 'status');
  if (raw.tags !== undefined) set.tags = [...new Set(strArr(raw.tags, 'tags', { max: 10, itemMax: 40 }))];
  if (raw.sentiment !== undefined) set.sentiment = raw.sentiment === null ? null : oneOf(raw.sentiment, ['positive', 'neutral', 'negative'] as const, 'sentiment');
  if (raw.assigneeId !== undefined) { if (!raw.assigneeId) { set.assignedTo = null; set.assignedToModel = null; } else { set.assignedToModel = await assertAssignable(ctx.workspaceId, String(raw.assigneeId)); set.assignedTo = String(raw.assigneeId); } }
  if (!Object.keys(set).length) return fail('VALIDATION_ERROR', 'Nothing to update.');
  await MarketingComment.updateOne({ _id: c._id }, { $set: set });
  return publicComment((await loadComment(ctx.workspaceId, id)), await MarketingConnection.findById(c.connectionId).select('provider displayName status scopes sandbox').lean(), (await getSettings(ctx.workspaceId)).pausedProviders);
}
export async function replyToComment(ctx: AuditCtx, id: string, textRaw: unknown, o: { origin?: 'person' | 'automation' } = {}) {
  const c = await loadComment(ctx.workspaceId, id);
  const text = str(textRaw, 'text', { max: 1000 });
  const x = await adapterContext(ctx.workspaceId, c.connectionId, { need: 'reply_to_comment' });
  try {
    const r = await x.adapter.replyToComment!(x.ctx, { commentId: c.providerCommentId, text });
    await MarketingComment.updateOne({ _id: c._id }, { $push: { replies: { providerReplyId: r.providerReplyId, text, sentBy: oid(ctx.actor?.id ?? ctx.workspaceId), sentByModel: ctx.actor?.model ?? 'User', status: 'sent', sentAt: new Date() } }, $set: { internalStatus: 'replied' } });
    if (o.origin !== 'automation') await recordAudit(ctx, 'comment.replied', 'comment', c._id, { provider: c.provider });
    return publicComment((await loadComment(ctx.workspaceId, id)), x.connection, x.settings.pausedProviders);
  } catch (e: any) {
    const k = e instanceof ProviderHttpError ? classifyProviderFailure({ ...e.failure, idempotentCall: false }) : null;
    await MarketingComment.updateOne({ _id: c._id }, { $push: { replies: { text, sentBy: oid(ctx.actor?.id ?? ctx.workspaceId), sentByModel: ctx.actor?.model ?? 'User', status: 'failed', errorCode: k?.errorCode ?? 'INTERNAL_ERROR', sentAt: new Date() } } });
    if (k && (k.failureClass === 'auth' || k.failureClass === 'permission')) await markNeedsReauth(c.connectionId as any, k.safeMessage);
    if (k) throw new MarketingError(k.errorCode, k.safeMessage);
    throw e;
  }
}
export async function moderateComment(ctx: AuditCtx, id: string, action: unknown) {
  const c = await loadComment(ctx.workspaceId, id);
  const a = oneOf(action, ['hide', 'unhide'] as const, 'action');
  const x = await adapterContext(ctx.workspaceId, c.connectionId, { need: 'moderate_comments' });
  if (!x.adapter.hideComment) return fail('UNSUPPORTED_CAPABILITY', 'Not available through this platform connection.');
  try { await x.adapter.hideComment(x.ctx, { commentId: c.providerCommentId, hidden: a === 'hide' }); }
  catch (e: any) { if (e instanceof ProviderHttpError) { const k = classifyProviderFailure({ ...e.failure, idempotentCall: true }); throw new MarketingError(k.errorCode, k.safeMessage); } throw e; }
  await MarketingComment.updateOne({ _id: c._id }, { $set: { moderationStatus: a === 'hide' ? 'hidden' : 'visible' } });
  await recordAudit(ctx, `comment.${a}`, 'comment', c._id, { provider: c.provider });
  return publicComment((await loadComment(ctx.workspaceId, id)), x.connection, x.settings.pausedProviders);
}

export async function inboxStats(workspaceId: string, userId: string) {
  const since = new Date(Date.now() - 30 * 86_400_000);
  const open: Record<string, any> = { workspaceId, internalStatus: { $in: ['open', 'pending'] } };
  const [openN, unassigned, unread, mine, openComments, awaiting, oldest, sla] = await Promise.all([
    MarketingConversation.countDocuments(open),
    MarketingConversation.countDocuments({ ...open, assignedTo: null }),
    MarketingConversation.countDocuments({ workspaceId, unreadCount: { $gt: 0 } }),
    MarketingConversation.countDocuments({ ...open, assignedTo: userId }),
    MarketingComment.countDocuments({ workspaceId, internalStatus: 'open' }),
    MarketingConversation.countDocuments({ ...open, lastMessageDirection: 'in' }),
    MarketingConversation.findOne({ ...open, lastMessageDirection: 'in', lastInboundAt: { $ne: null } }).sort({ lastInboundAt: 1 }).select('lastInboundAt').lean(),
    MarketingConversation.aggregate([{ $match: { workspaceId: new mongoose.Types.ObjectId(workspaceId), firstResponseAt: { $gte: since } } }, { $group: { _id: null, avgMs: { $avg: { $subtract: ['$firstResponseAt', '$createdAt'] } }, n: { $sum: 1 } } }]),
  ]);
  const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));
  // Service levels are reported from stored timestamps only: no data is "null", never a made-up zero.
  return {
    open: openN, unassigned, unread, mine, openComments,
    awaitingReply: awaiting,
    oldestWaitingMinutes: oldest?.lastInboundAt ? minutes(Date.now() - new Date(oldest.lastInboundAt).getTime()) : null,
    avgFirstResponseMinutes: sla[0]?.n ? minutes(sla[0].avgMs) : null,
    firstResponseSamples: sla[0]?.n ?? 0,
    slaWindowDays: 30,
  };
}

export { getAdapter };
