import mongoose from 'mongoose';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingAutomationRun from '../../models/MarketingAutomationRun';
import { createActivityNotification } from '../notificationService';
import { logEvent } from './log';
import { refreshConnectionToken } from './connectionService';
import { reapMedia } from './mediaService';
import MarketingAiGeneration from '../../models/MarketingAiGeneration';
import MarketingSettings from '../../models/MarketingSettings';
import MarketingConversation from '../../models/MarketingConversation';
import MarketingMessage from '../../models/MarketingMessage';
import { syncInsights } from './analyticsService';
import { processRuns } from './automationService';
import { processDueJobs } from './publishingWorker';
import { processWebhookEvents } from './webhookService';
import { processCampaignTick } from './whatsappService';
import { withJobLogging } from '../../services/errorLogService';

/**
 * Background workers for the Marketing module. All of them are safe to run on several instances at
 * once: each claims work atomically with a lease (see the services). Set MARKETING_JOBS_DISABLED=true
 * to switch the whole set off on one instance (e.g. a read-only replica).
 */
const guard = (name: string, fn: () => Promise<unknown>) => {
  let busy = false;
  return async () => {
    if (busy) return; busy = true;
    try { await fn(); } catch (e: any) { logEvent('error', 'jobs.tick_failed', { job: name, error: String(e?.message) }); } finally { busy = false; }
  };
};

/**
 * Expired tokens become "needs reconnecting". Tokens expiring within 7 days are first EXTENDED where the platform allows it
 * (Meta/WhatsApp); only if that is not possible is the owner warned — once.
 */
export async function tokenSweep(now = new Date()): Promise<{ expired: number; warned: number; refreshed: number }> {
  // Refresh FIRST, including tokens that have just lapsed: an X token lives ~2 h, so flagging "expired" before trying the
  // refresh token would send every X connection to "needs reconnecting" after two hours.
  const candidates = await MarketingConnection.find({ status: 'connected', tokenExpiresAt: { $ne: null, $lte: new Date(now.getTime() + 7 * 86_400_000) } }).select('workspaceId displayName provider metadata tokenExpiresAt').limit(500);
  let warned = 0; let refreshed = 0;
  for (const c of candidates) {
    if ((await refreshConnectionToken(c._id)) === 'refreshed') { refreshed++; logEvent('info', 'connection.token_refreshed', { connectionId: String(c._id), provider: c.provider }); continue; }
    if (c.tokenExpiresAt && c.tokenExpiresAt <= now) continue; // handled below
    if ((c.metadata as any)?.expiryNotifiedAt) continue;
    await MarketingConnection.updateOne({ _id: c._id }, { $set: { 'metadata.expiryNotifiedAt': now } });
    warned++;
    await createActivityNotification({ workspaceId: String(c.workspaceId), actorId: null, baseRecipientIds: [String(c.workspaceId)], event: 'marketing_connection_expiring', title: 'A connected account will need reconnecting soon', message: `${c.displayName} (${c.provider}) loses access within 7 days. Reconnect it to keep publishing.`, link: '/dashboard/marketing/integrations' }).catch(() => null);
  }
  const expired = await MarketingConnection.updateMany({ status: 'connected', tokenExpiresAt: { $ne: null, $lte: now } }, { $set: { status: 'needs_reauth', statusReason: 'The access token expired.', lastErrorAt: now } });
  return { expired: expired.modifiedCount, warned, refreshed };
}

/** Generated drafts are kept for each workspace's `ai.historyDays` (default 30, max 90). */
export async function purgeAiHistory(now = new Date()): Promise<number> {
  let removed = 0;
  const purge = async (ids: mongoose.Types.ObjectId[], days: number) => {
    if (!ids.length) return;
    const r = await MarketingAiGeneration.deleteMany({ workspaceId: { $in: ids }, createdAt: { $lt: new Date(now.getTime() - days * 86_400_000) } });
    removed += r.deletedCount ?? 0;
  };
  for (const days of await MarketingSettings.distinct('ai.historyDays')) if (typeof days === 'number') await purge(await MarketingSettings.find({ 'ai.historyDays': days }).distinct('workspaceId'), days);
  await purge(await MarketingSettings.find({ 'ai.historyDays': { $exists: false } }).distinct('workspaceId'), 30);
  return removed;
}

/**
 * Enforces each workspace's `retention.messageDays` (30–3650, default 365): messages older than that are deleted, and a
 * conversation whose last activity is older than the window and which has no messages left goes with them. Without this the
 * setting would only LOOK like a retention policy.
 */
export async function purgeOldMessages(now = new Date()): Promise<{ messages: number; conversations: number }> {
  const out = { messages: 0, conversations: 0 };
  const run = async (ids: mongoose.Types.ObjectId[], days: number) => {
    if (!ids.length) return;
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    out.messages += (await MarketingMessage.deleteMany({ workspaceId: { $in: ids }, createdAt: { $lt: cutoff } })).deletedCount ?? 0;
    for (;;) {
      const stale = await MarketingConversation.find({ workspaceId: { $in: ids }, lastMessageAt: { $lt: cutoff } }).select('_id').limit(500).lean();
      if (!stale.length) break;
      const keep = new Set((await MarketingMessage.distinct('conversationId', { conversationId: { $in: stale.map((c) => c._id) } })).map(String));
      const gone = stale.filter((c) => !keep.has(String(c._id))).map((c) => c._id);
      if (!gone.length) break; // the rest still hold newer messages
      out.conversations += (await MarketingConversation.deleteMany({ _id: { $in: gone } })).deletedCount ?? 0;
      if (stale.length < 500) break;
    }
  };
  for (const days of await MarketingSettings.distinct('retention.messageDays')) if (typeof days === 'number') await run(await MarketingSettings.find({ 'retention.messageDays': days }).distinct('workspaceId'), days);
  await run(await MarketingSettings.find({ 'retention.messageDays': { $exists: false } }).distinct('workspaceId'), 365);
  return out;
}

export async function runMarketingMaintenance() {
  // Old dry runs have no value once published; real runs expire by TTL.
  await MarketingAutomationRun.deleteMany({ dryRun: true, createdAt: { $lt: new Date(Date.now() - 7 * 86_400_000) } });
  const media = await reapMedia();
  const aiDrafts = await purgeAiHistory();
  const messages = await purgeOldMessages();
  return { media, aiDrafts, messages };
}

export function startMarketingJobs(): void {
  if (process.env.MARKETING_JOBS_DISABLED === 'true') { console.log('[marketing/jobs] disabled by MARKETING_JOBS_DISABLED'); return; }
  const every = (ms: number, name: string, fn: () => Promise<unknown>) => setInterval(withJobLogging(`marketing:${name}`, guard(name, fn)), ms).unref();
  every(15_000, 'publishing', () => processDueJobs());
  every(10_000, 'webhooks', () => processWebhookEvents());
  every(10_000, 'whatsapp', () => processCampaignTick());
  every(15_000, 'automation', () => processRuns());
  every(60 * 60_000, 'insights', () => syncInsights());
  every(60 * 60_000, 'token-sweep', () => tokenSweep());
  every(24 * 60 * 60_000, 'maintenance', () => runMarketingMaintenance());
  console.log('[marketing/jobs] started (publishing 15s · webhooks 10s · whatsapp 10s · automation 15s · hourly insights + token sweep)');
}
