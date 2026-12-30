import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import Lead from '../models/Lead';
import Deal from '../models/Deal';
import { createActivityNotification, getWorkspaceAdminIds } from '../services/notificationService';

/**
 * Follow-up reminder job — runs hourly.
 *
 * Any Lead/Deal that hasn't been touched in 24h (and isn't in a closed/final
 * status) gets a "needs a follow-up" activity notification sent to:
 *   - the workspace owner
 *   - every Admin-accessLevel team member
 *   - the record's assignee (Lead: assignedToId, Deal: ownerId)
 *   - the record's creator/owner field (Lead: ownerId)
 *   - anyone who has clicked "Follow" on that record (handled automatically
 *     by createActivityNotification's Watch-model union — see notificationService.ts)
 *
 * Re-notify cadence: `lastFollowUpReminderAt` is stamped when a reminder
 * fires, and the query only re-fires once that stamp is itself >= 24h old —
 * so a record silently sitting untouched gets nudged once every 24h, not
 * once every cron tick. The moment someone actually acts on the record,
 * lastActivityAt (Lead) / updatedAt (Deal) moves forward and the record
 * drops out of the stale query immediately, regardless of the stamp.
 */

const LEAD_TERMINAL_STATUSES = [
  'Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted',
] as const;

const DEAL_TERMINAL_STAGES = ['won', 'lost'] as const;

const STALE_MS = 24 * 60 * 60 * 1000;

// Cache admin-id lookups per workspace for the lifetime of a single run —
// dozens of stale records in the same workspace shouldn't repeat the query.
async function buildAdminCache() {
  const cache = new Map<string, string[]>();
  return async (workspaceId: string): Promise<string[]> => {
    const key = String(workspaceId);
    if (!cache.has(key)) {
      cache.set(key, await getWorkspaceAdminIds(key));
    }
    return cache.get(key)!;
  };
}

async function runLeadReminders(cutoff: Date, getAdminIds: (workspaceId: string) => Promise<string[]>) {
  const staleLeads = await Lead.find({
    isDeleted: false,
    isSpam: false,
    status: { $nin: LEAD_TERMINAL_STATUSES },
    lastActivityAt: { $lte: cutoff },
    $or: [
      { lastFollowUpReminderAt: null },
      { lastFollowUpReminderAt: { $lte: cutoff } },
    ],
  }).select('_id workspaceId name company ownerId assignedToId lastActivityAt');

  for (const lead of staleLeads) {
    if (await isSwitchedOff(lead.workspaceId, 'crm.sales.leads')) continue;
    const adminIds = await getAdminIds(String(lead.workspaceId));
    const baseRecipientIds = [
      String(lead.workspaceId), // workspace owner's User._id
      lead.ownerId ? String(lead.ownerId) : null,
      lead.assignedToId ? String(lead.assignedToId) : null,
      ...adminIds,
    ];

    const idleHours = Math.floor((Date.now() - lead.lastActivityAt.getTime()) / (60 * 60 * 1000));

    await createActivityNotification({
      workspaceId: String(lead.workspaceId),
      actorId: null,
      baseRecipientIds,
      module: 'lead',
      entityId: String(lead._id),
      event: 'follow-up-due',
      title: 'Lead needs a follow-up',
      message: `${lead.name}${lead.company ? ` (${lead.company})` : ''} has had no activity for ${idleHours}h — time to follow up.`,
      link: `/dashboard/leads?openId=${lead._id}`,
    });

    lead.lastFollowUpReminderAt = new Date();
    await lead.save();
  }

  return staleLeads.length;
}

async function runDealReminders(cutoff: Date, getAdminIds: (workspaceId: string) => Promise<string[]>) {
  const staleDeals = await Deal.find({
    isDeleted: false,
    isSpam: false,
    stage: { $nin: DEAL_TERMINAL_STAGES },
    updatedAt: { $lte: cutoff },
    $or: [
      { lastFollowUpReminderAt: null },
      { lastFollowUpReminderAt: { $lte: cutoff } },
    ],
  }).select('_id workspaceId dealName company ownerId updatedAt');

  for (const deal of staleDeals) {
    if (await isSwitchedOff(deal.workspaceId, 'crm.sales.deals')) continue;
    const adminIds = await getAdminIds(String(deal.workspaceId));
    const baseRecipientIds = [
      String(deal.workspaceId), // workspace owner's User._id
      deal.ownerId ? String(deal.ownerId) : null,
      ...adminIds,
    ];

    const idleHours = Math.floor((Date.now() - deal.updatedAt.getTime()) / (60 * 60 * 1000));

    await createActivityNotification({
      workspaceId: String(deal.workspaceId),
      actorId: null,
      baseRecipientIds,
      module: 'deal',
      entityId: String(deal._id),
      event: 'follow-up-due',
      title: 'Deal needs a follow-up',
      message: `${deal.dealName}${deal.company ? ` (${deal.company})` : ''} has had no activity for ${idleHours}h — time to follow up.`,
      link: `/dashboard/deals?openId=${deal._id}`,
    });

    deal.lastFollowUpReminderAt = new Date();
    await deal.save();
  }

  return staleDeals.length;
}

export function startFollowUpReminderJob(): void {
  cron.schedule('0 * * * *', async () => {
    console.log('[followUpReminders] Running stale lead/deal follow-up job...');
    try {
      const cutoff = new Date(Date.now() - STALE_MS);
      const getAdminIds = await buildAdminCache();

      const leadCount = await runLeadReminders(cutoff, getAdminIds);
      const dealCount = await runDealReminders(cutoff, getAdminIds);

      console.log(`[followUpReminders] Sent ${leadCount} lead reminder(s), ${dealCount} deal reminder(s).`);
    } catch (err) {
      console.error('[followUpReminders] Job failed:', err);
    }
  });
}