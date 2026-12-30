/**
 * Provider callbacks into the automation module:
 *  - an inbound WhatsApp message  → a reply on the lead/deal we messaged (stops workflows that exit on response)
 *  - a WhatsApp delivery status   → delivered / read / failed on the message log
 *  - an email leaving the outbox  → sent / failed on the message log
 * Each is idempotent and cheap when there is nothing of ours to update. Called from Marketing's webhook handler and the
 * email worker inside try/catch: a failure here must never break those pipelines.
 */
import mongoose from 'mongoose';
import AutomationCommLog from '../../models/AutomationCommLog';
import Deal from '../../models/Deal';
import Lead from '../../models/Lead';
import { createActivityNotification } from '../notificationService';
import { wakeRecordExecutions } from './engine';

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const RANK: Record<string, number> = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4 };

export async function onWhatsAppInbound(workspaceId: string, p: { phoneKey: string; text?: string; providerMessageId: string; at: Date }): Promise<number> {
  const outs: any[] = await AutomationCommLog.find({ workspaceId, channel: 'whatsapp', direction: 'out', recipient: p.phoneKey, createdAt: { $gte: new Date(Date.now() - 30 * 86_400_000) }, status: { $in: ['sent', 'delivered', 'read'] } }).sort({ createdAt: -1 }).limit(50).lean();
  if (!outs.length) return 0;
  const seen = new Set<string>(); let n = 0;
  for (const o of outs) {
    const key = `${o.leadId ?? ''}:${o.dealId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await AutomationCommLog.create({ workspaceId, leadId: o.leadId ?? null, dealId: o.dealId ?? null, recordName: o.recordName, channel: 'whatsapp', direction: 'in', recipient: p.phoneKey, status: 'received', preview: String(p.text || '').slice(0, 300), providerMessageId: p.providerMessageId, sentAt: p.at, dedupeKey: `in:${p.providerMessageId}:${key}` });
    } catch (e: any) { if (e?.code === 11000) continue; throw e; }
    n++;
    await AutomationCommLog.updateMany({ workspaceId, channel: 'whatsapp', direction: 'out', recipient: p.phoneKey, leadId: o.leadId ?? null, dealId: o.dealId ?? null, repliedAt: null }, { $set: { repliedAt: p.at } });
    // A reply is real contact: it counts as activity on the lead (so "inactive" and "no response" triggers see it).
    const note = { at: p.at, text: `WhatsApp reply received${p.text ? `: “${String(p.text).slice(0, 120)}”` : ''}`, actor: 'WhatsApp', type: 'note' };
    let ownerIds: string[] = []; let name = o.recordName || 'A lead'; let module: 'lead' | 'deal' = 'lead'; let id = String(o.leadId ?? '');
    if (o.leadId) {
      const lead: any = await Lead.findOneAndUpdate({ _id: o.leadId, workspaceId }, { $max: { lastActivityAt: p.at }, $push: { activity: { $each: [note], $position: 0 } } }, { returnDocument: 'after' }).select('ownerId assignedToId name').lean();
      if (lead) { ownerIds = [lead.assignedToId, lead.ownerId].filter(Boolean).map(String); name = lead.name || name; }
    } else if (o.dealId) {
      module = 'deal'; id = String(o.dealId);
      const deal: any = await Deal.findOneAndUpdate({ _id: o.dealId, workspaceId }, { $push: { activity: { $each: [note], $position: 0 } } }, { returnDocument: 'after' }).select('ownerId dealName').lean();
      if (deal) { ownerIds = [String(deal.ownerId)]; name = deal.dealName || name; }
    }
    await wakeRecordExecutions(workspaceId, { leadId: o.leadId ? String(o.leadId) : null, dealId: o.dealId ? String(o.dealId) : null });
    if (ownerIds.length && id) {
      createActivityNotification({ workspaceId, actorId: null, baseRecipientIds: ownerIds, module, entityId: id, event: 'automation-replied', title: 'Lead replied on WhatsApp', message: `${name} replied to your WhatsApp message.`, link: `/dashboard/${module === 'lead' ? 'leads' : 'deals'}?openId=${id}` }).catch(() => undefined);
    }
  }
  return n;
}

export async function onWhatsAppStatus(workspaceId: string, providerMessageId: string, status: string, at: Date, errorCode?: string | number | null): Promise<boolean> {
  const log: any = await AutomationCommLog.findOne({ workspaceId, providerMessageId, direction: 'out' }).select('status').lean();
  if (!log) return false;
  if (status === 'failed') {
    await AutomationCommLog.updateOne({ _id: log._id }, { $set: { status: 'failed', errorCode: errorCode ? `WA_${errorCode}` : 'DELIVERY_FAILED', errorMessage: 'WhatsApp could not deliver this message.' } });
    return true;
  }
  if (!(status in RANK) || RANK[status] <= (RANK[log.status] ?? 0)) return true;
  await AutomationCommLog.updateOne({ _id: log._id }, { $set: { status, [`${status}At`]: at } });
  return true;
}

export async function onEmailSettled(outboxId: unknown, outcome: 'sent' | 'failed', info: { error?: string | null; at?: Date } = {}): Promise<void> {
  if (outcome === 'sent') await AutomationCommLog.updateOne({ emailOutboxId: outboxId as any, status: 'queued' }, { $set: { status: 'sent', sentAt: info.at ?? new Date() } });
  else await AutomationCommLog.updateOne({ emailOutboxId: outboxId as any, status: { $in: ['queued', 'sent'] } }, { $set: { status: 'failed', errorCode: 'EMAIL_FAILED', errorMessage: String(info.error || 'The email could not be delivered.').slice(0, 300) } });
}
