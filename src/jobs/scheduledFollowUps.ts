import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import Lead from '../models/Lead';
import Deal from '../models/Deal';
import { createActivityNotification, getWorkspaceAdminIds } from '../services/notificationService';
import { istDateKey, endOfISTDay, startOfISTDay } from '../utils/istDate';

/**
 * Scheduled follow-up reminder job (Feature #34) — runs hourly, but each
 * record is only ever reminded once per IST calendar day.
 *
 * Distinct from jobs/followUpReminders.ts (the generic "no activity for 24h"
 * nudge): this job fires specifically off a user-picked `followUpDate` —
 * anything due **today** or **overdue** (a date strictly before today) gets
 * a reminder. "Upcoming" (future-dated) follow-ups are for the Follow-up
 * Manager's list view only and are not proactively notified — see
 * controllers/followUps.ts listFollowUps() for that bucket.
 *
 * Once-per-day gating: `followUpReminderSentAt` is stamped with "now" the
 * moment a reminder goes out, and the query only re-fires once that stamp's
 * OWN IST calendar day is in the past (i.e. a new day has started). This
 * means someone who is 5 days overdue gets exactly one nudge per day, not
 * one per hour, while someone who reschedules the date (which clears the
 * stamp — see controllers/followUps.ts setFollowUp()) gets a fresh reminder
 * cycle immediately.
 */

async function buildAdminCache() {
  const cache = new Map<string, string[]>();
  return async (workspaceId: string): Promise<string[]> => {
    const key = String(workspaceId);
    if (!cache.has(key)) cache.set(key, await getWorkspaceAdminIds(key));
    return cache.get(key)!;
  };
}

/** True if `stamp` was sent on a prior IST calendar day (or never sent). */
function needsReminderToday(stamp: Date | null | undefined): boolean {
  if (!stamp) return true;
  return istDateKey(stamp) !== istDateKey(new Date());
}

async function runLeadFollowUps(getAdminIds: (workspaceId: string) => Promise<string[]>) {
  const dueCutoff = endOfISTDay(); // anything due-by-end-of-today, including overdue
  const todayStart = startOfISTDay();

  const candidates = await Lead.find({
    isDeleted: false,
    isSpam: false,
    status: { $nin: ['Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted'] },
    followUpDate: { $ne: null, $lte: dueCutoff },
  }).select('_id workspaceId name company ownerId assignedToId followUpDate followUpReminderSentAt followUpCreatedById');

  let sent = 0;
  for (const lead of candidates) {
    if (!needsReminderToday(lead.followUpReminderSentAt)) continue;
    if (await isSwitchedOff(lead.workspaceId, 'crm.sales.leads', 'crm.sales.follow-ups')) continue;

    const adminIds = await getAdminIds(String(lead.workspaceId));
    const baseRecipientIds = [
      String(lead.workspaceId),
      lead.ownerId ? String(lead.ownerId) : null,
      lead.assignedToId ? String(lead.assignedToId) : null,
      lead.followUpCreatedById ? String(lead.followUpCreatedById) : null,
      ...adminIds,
    ];

    const isOverdue = lead.followUpDate! < todayStart;
    const label = isOverdue ? 'overdue' : 'due today';

    await createActivityNotification({
      workspaceId: String(lead.workspaceId),
      actorId: null,
      baseRecipientIds,
      module: 'lead',
      entityId: String(lead._id),
      event: 'scheduled-follow-up-due',
      title: isOverdue ? 'Follow-up overdue' : 'Follow-up due today',
      message: `${lead.name}${lead.company ? ` (${lead.company})` : ''}'s follow-up is ${label}.`,
      link: `/dashboard/leads?openId=${lead._id}`,
    });

    lead.followUpReminderSentAt = new Date();
    await lead.save();
    sent++;
  }
  return sent;
}

async function runDealFollowUps(getAdminIds: (workspaceId: string) => Promise<string[]>) {
  const dueCutoff = endOfISTDay();
  const todayStart = startOfISTDay();

  const candidates = await Deal.find({
    isDeleted: false,
    isSpam: false,
    stage: { $nin: ['won', 'lost'] },
    followUpDate: { $ne: null, $lte: dueCutoff },
  }).select('_id workspaceId dealName company ownerId followUpDate followUpReminderSentAt followUpCreatedById');

  let sent = 0;
  for (const deal of candidates) {
    if (!needsReminderToday(deal.followUpReminderSentAt)) continue;
    if (await isSwitchedOff(deal.workspaceId, 'crm.sales.deals', 'crm.sales.follow-ups')) continue;

    const adminIds = await getAdminIds(String(deal.workspaceId));
    const baseRecipientIds = [
      String(deal.workspaceId),
      deal.ownerId ? String(deal.ownerId) : null,
      deal.followUpCreatedById ? String(deal.followUpCreatedById) : null,
      ...adminIds,
    ];

    const isOverdue = deal.followUpDate! < todayStart;
    const label = isOverdue ? 'overdue' : 'due today';

    await createActivityNotification({
      workspaceId: String(deal.workspaceId),
      actorId: null,
      baseRecipientIds,
      module: 'deal',
      entityId: String(deal._id),
      event: 'scheduled-follow-up-due',
      title: isOverdue ? 'Follow-up overdue' : 'Follow-up due today',
      message: `${deal.dealName}${deal.company ? ` (${deal.company})` : ''}'s follow-up is ${label}.`,
      link: `/dashboard/deals?openId=${deal._id}`,
    });

    deal.followUpReminderSentAt = new Date();
    await deal.save();
    sent++;
  }
  return sent;
}

export function startScheduledFollowUpJob(): void {
  cron.schedule('10 * * * *', async () => {
    console.log('[scheduledFollowUps] Running Today/Overdue follow-up reminder job...');
    try {
      const getAdminIds = await buildAdminCache();
      const leadCount = await runLeadFollowUps(getAdminIds);
      const dealCount = await runDealFollowUps(getAdminIds);
      console.log(`[scheduledFollowUps] Sent ${leadCount} lead reminder(s), ${dealCount} deal reminder(s).`);
    } catch (err) {
      console.error('[scheduledFollowUps] Job failed:', err);
    }
  });
}
