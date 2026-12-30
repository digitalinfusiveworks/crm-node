/**
 * Operational metrics (handover §6: dashboards and alerts for critical service health).
 *  - workspaceMetrics(): one workspace's queues and freshness, for the in-app health page.
 *  - platformMetricsText(): platform-wide aggregates in Prometheus text format for a scraper. Aggregates only: no tenant
 *    identifiers, no personal data. Served at GET /api/v1/marketing/metrics, only when MARKETING_METRICS_TOKEN is set.
 */
import mongoose from 'mongoose';
import MarketingAutomationRun from '../../models/MarketingAutomationRun';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingPublishingJob from '../../models/MarketingPublishingJob';
import MarketingRecipient from '../../models/MarketingRecipient';
import MarketingWebhookEvent from '../../models/MarketingWebhookEvent';

type Counts = Record<string, number>;
const byStatus = async (M: mongoose.Model<any>, match: Record<string, any>): Promise<Counts> => {
  const rows = await M.aggregate([{ $match: match }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  return Object.fromEntries(rows.map((r: any) => [String(r._id), r.n as number]));
};
const ageSeconds = (d?: Date | null) => (d ? Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 1000)) : 0);
const STALE_INSIGHTS_MS = 3 * 3_600_000;

async function gather(match: Record<string, any>) {
  const now = new Date();
  const since = new Date(now.getTime() - 86_400_000);
  const [jobs, oldestDue, recipients, runs, connections, staleInsights] = await Promise.all([
    byStatus(MarketingPublishingJob, match),
    MarketingPublishingJob.findOne({ ...match, status: 'queued', nextAttemptAt: { $lte: now } }).sort({ nextAttemptAt: 1 }).select('nextAttemptAt').lean(),
    byStatus(MarketingRecipient, { ...match, status: { $in: ['queued', 'sending', 'failed'] } }),
    byStatus(MarketingAutomationRun, { ...match, createdAt: { $gte: since }, dryRun: false }),
    byStatus(MarketingConnection, { ...match, status: { $ne: 'disconnected' } }),
    MarketingConnection.countDocuments({ ...match, status: 'connected', sandbox: { $ne: true }, grantedCapabilities: 'read_insights', $or: [{ lastSyncedAt: null }, { lastSyncedAt: { $lt: new Date(now.getTime() - STALE_INSIGHTS_MS) } }] }),
  ]);
  return { jobs, oldestDueSeconds: ageSeconds((oldestDue as any)?.nextAttemptAt), recipients, runs, connections, staleInsights };
}

export async function workspaceMetrics(workspaceId: string) {
  const g = await gather({ workspaceId: new mongoose.Types.ObjectId(workspaceId) });
  return {
    generatedAt: new Date().toISOString(),
    publishing: { byStatus: g.jobs, oldestDueSeconds: g.oldestDueSeconds, needsDecision: g.jobs.uncertain ?? 0, deadLettered: g.jobs.dead ?? 0 },
    whatsapp: { recipientsByStatus: g.recipients },
    automation: { runsLast24hByStatus: g.runs },
    connections: { byStatus: g.connections, accountsWithStaleInsights: g.staleInsights },
  };
}

const esc = (v: string) => v.replace(/[\\\n"]/g, '_');
const gauge = (name: string, help: string, rows: Array<[Record<string, string>, number]>) =>
  `# HELP ${name} ${help}\n# TYPE ${name} gauge\n` + rows.map(([l, v]) => `${name}${Object.keys(l).length ? `{${Object.entries(l).map(([k, x]) => `${k}="${esc(x)}"`).join(',')}}` : ''} ${v}`).join('\n') + '\n';

export async function platformMetricsText(): Promise<string> {
  const g = await gather({});
  const wh = await byStatus(MarketingWebhookEvent, {});
  const oldestWh = await MarketingWebhookEvent.findOne({ status: { $in: ['received', 'failed'] } }).sort({ receivedAt: 1 }).select('receivedAt').lean();
  const rows = (c: Counts): Array<[Record<string, string>, number]> => Object.entries(c).map(([s, n]) => [{ status: s }, n]);
  return [
    gauge('marketing_publish_jobs', 'Publishing jobs by status', rows(g.jobs)),
    gauge('marketing_publish_oldest_due_seconds', 'Age of the oldest publishing job that is due and not yet claimed (alert if growing)', [[{}, g.oldestDueSeconds]]),
    gauge('marketing_webhook_events', 'Stored webhook events by status', rows(wh)),
    gauge('marketing_webhook_oldest_pending_seconds', 'Age of the oldest webhook event still waiting to be processed', [[{}, ageSeconds((oldestWh as any)?.receivedAt)]]),
    gauge('marketing_whatsapp_recipients', 'WhatsApp recipient rows that are queued, sending or failed', rows(g.recipients)),
    gauge('marketing_automation_runs_24h', 'Automation runs in the last 24 hours by status', rows(g.runs)),
    gauge('marketing_connections', 'Connected accounts by status', rows(g.connections)),
    gauge('marketing_accounts_stale_insights', 'Accounts that provide insights but have not synced for over 3 hours', [[{}, g.staleInsights]]),
  ].join('');
}
