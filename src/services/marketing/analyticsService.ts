import mongoose from 'mongoose';
import MarketingAttribution from '../../models/MarketingAttribution';
import MarketingAuditEvent from '../../models/MarketingAuditEvent';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingConversation from '../../models/MarketingConversation';
import MarketingMetricDaily from '../../models/MarketingMetricDaily';
import MarketingPost from '../../models/MarketingPost';
import MarketingRecipient from '../../models/MarketingRecipient';
import MarketingWebhookEvent from '../../models/MarketingWebhookEvent';
import MarketingWhatsAppCampaign from '../../models/MarketingWhatsAppCampaign';
import { PROVIDER_LABEL } from '../../config/marketing';
import { recordAudit, systemCtx } from './auditService';
import { markNeedsReauth, markSynced } from './connectionService';
import { ProviderHttpError } from './providers/types';
import { effectiveCapabilities, getAdapter } from './providers/registry';
import { classifyProviderFailure } from './retryRules';
import { getSettings } from './settingsService';
import { METRIC_DEFS, dayKeys, freshness, normalizeInsights, percentChange, previousPeriod, safeRate } from './metrics';
import { adapterContext } from './connectionService';

/**
 * Analytics (handover §12). Two rules:
 *  1. Nothing is invented. A KPI with no real data is `null` with `available: false` and the reason —
 *     the UI shows "no data yet", never a placeholder number.
 *  2. Provider metrics keep their source. Metrics with different definitions are never added together;
 *     each KPI states where it came from and what it means.
 */
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
export interface Range { from: Date; to: Date }

interface Kpi { key: string; label: string; value: number | null; previous: number | null; changePercent: number | null; available: boolean; unavailableReason: string | null; source: string; definition: string }
const kpi = (key: string, label: string, value: number | null, previous: number | null, source: string, definition: string, reason: string | null = null): Kpi =>
  ({ key, label, value, previous, changePercent: value !== null && previous !== null ? percentChange(value, previous) : null, available: value !== null, unavailableReason: value === null ? reason : null, source, definition });

async function publishedCount(ws: string, r: Range, connectionIds?: string[]): Promise<number> {
  const m: Record<string, any> = { workspaceId: oid(ws), isDeleted: false };
  const t: Record<string, any> = { 'targets.status': 'published', 'targets.publishedAt': { $gte: r.from, $lte: r.to } };
  if (connectionIds?.length) t['targets.connectionId'] = { $in: connectionIds.map(oid) };
  const rows = await MarketingPost.aggregate([{ $match: m }, { $unwind: '$targets' }, { $match: t }, { $count: 'n' }]);
  return rows[0]?.n ?? 0;
}
async function metricSum(ws: string, r: Range, metric: string, connectionIds?: string[]): Promise<{ sum: number; rows: number }> {
  const f: Record<string, any> = { workspaceId: oid(ws), entityType: 'account', metricDate: { $gte: r.from.toISOString().slice(0, 10), $lte: r.to.toISOString().slice(0, 10) }, [`metrics.${metric}`]: { $exists: true } };
  if (connectionIds?.length) f.connectionId = { $in: connectionIds.map(oid) };
  const rows = await MarketingMetricDaily.aggregate([{ $match: f }, { $group: { _id: null, sum: { $sum: `$metrics.${metric}` }, n: { $sum: 1 } } }]);
  return { sum: rows[0]?.sum ?? 0, rows: rows[0]?.n ?? 0 };
}
async function waSent(ws: string, r: Range): Promise<{ sent: number; delivered: number }> {
  const rows = await MarketingRecipient.aggregate([{ $match: { workspaceId: oid(ws), sentAt: { $gte: r.from, $lte: r.to } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const n = (s: string) => rows.find((x) => x._id === s)?.n ?? 0;
  return { sent: n('sent') + n('delivered') + n('read'), delivered: n('delivered') + n('read') };
}

export async function overview(ws: string, range: Range, connectionIds?: string[]) {
  const prev = previousPeriod(range.from, range.to);
  const settings = await getSettings(ws);
  const conns = await MarketingConnection.find({ workspaceId: ws, status: { $ne: 'disconnected' } }).select('provider displayName status lastSyncedAt scopes sandbox').lean();
  const insightConns = conns.filter((c: any) => effectiveCapabilities({ provider: c.provider, scopes: c.scopes, status: c.status }, { pausedProviders: settings.pausedProviders }).includes('read_insights') && !c.sandbox);
  const [pubNow, pubPrev, engNow, engPrev, convNow, convPrev, waNow, waPrev, leadsNow, leadsPrev, scheduled] = await Promise.all([
    publishedCount(ws, range, connectionIds), publishedCount(ws, prev, connectionIds),
    metricSum(ws, range, 'engagement', connectionIds), metricSum(ws, prev, 'engagement', connectionIds),
    MarketingConversation.countDocuments({ workspaceId: ws, createdAt: { $gte: range.from, $lte: range.to }, ...(connectionIds?.length ? { connectionId: { $in: connectionIds.map(oid) } } : {}) }),
    MarketingConversation.countDocuments({ workspaceId: ws, createdAt: { $gte: prev.from, $lte: prev.to } }),
    waSent(ws, range), waSent(ws, prev),
    MarketingAttribution.countDocuments({ workspaceId: ws, occurredAt: { $gte: range.from, $lte: range.to }, leadId: { $ne: null } }),
    MarketingAttribution.countDocuments({ workspaceId: ws, occurredAt: { $gte: prev.from, $lte: prev.to }, leadId: { $ne: null } }),
    MarketingPost.countDocuments({ workspaceId: ws, isDeleted: false, status: 'scheduled' }),
  ]);
  const noInsights = 'No platform insights have been synced yet. Connect an account with insights permission and wait for the next sync.';
  const kpis: Kpi[] = [
    kpi('scheduled_posts', 'Scheduled posts', scheduled, null, 'Cubigent', 'Posts waiting to publish, right now (not limited to the date range).'),
    kpi('published_posts', 'Published posts', pubNow, pubPrev, 'Cubigent', 'Channel posts the platform accepted within the range. One post to two channels counts as two.'),
    kpi('engagement', 'Engagement', engNow.rows ? engNow.sum : null, engPrev.rows ? engPrev.sum : null, 'Platform insights', METRIC_DEFS.engagement.description, noInsights),
    kpi('conversations', 'New conversations', convNow, convPrev, 'Cubigent inbox', 'Conversations that started in the range, across connected inbox channels.'),
    kpi('whatsapp_sent', 'WhatsApp messages sent', waNow.sent, waPrev.sent, 'WhatsApp', 'Campaign messages accepted by WhatsApp. Delivered: ' + waNow.delivered + '.'),
    kpi('leads_attributed', 'Leads attributed', leadsNow, leadsPrev, 'Cubigent CRM', 'Leads created from a marketing conversation, with how sure we are in the breakdown (deterministic / modeled / unknown).'),
  ];

  const [needsApproval, unassigned, failedPosts, deadHooks] = await Promise.all([
    MarketingPost.countDocuments({ workspaceId: ws, isDeleted: false, status: 'pending_approval' }),
    MarketingConversation.countDocuments({ workspaceId: ws, internalStatus: { $in: ['open', 'pending'] }, assignedTo: null }),
    MarketingPost.countDocuments({ workspaceId: ws, isDeleted: false, status: { $in: ['failed', 'partially_published'] }, updatedAt: { $gte: new Date(Date.now() - 7 * 86_400_000) } }),
    MarketingWebhookEvent.countDocuments({ status: 'dead' }),
  ]);
  const nextWa = await MarketingWhatsAppCampaign.findOne({ workspaceId: ws, status: 'scheduled', isDeleted: false }).sort({ scheduledAt: 1 }).select('name scheduledAt').lean();
  const attention = [
    needsApproval && { key: 'approvals', title: `${needsApproval} post${needsApproval > 1 ? 's need' : ' needs'} approval`, detail: 'Review content before it goes live.', link: '/dashboard/marketing/queue?status=pending_approval' },
    unassigned && { key: 'unassigned', title: `${unassigned} conversation${unassigned > 1 ? 's' : ''} unassigned`, detail: 'People are waiting for a reply.', link: '/dashboard/marketing/inbox?assignee=unassigned' },
    ...conns.filter((c: any) => c.status === 'needs_reauth').map((c: any) => ({ key: `reauth:${c._id}`, title: `${c.displayName} needs to be reconnected`, detail: 'Publishing and replies are paused for this account.', link: '/dashboard/marketing/integrations' })),
    failedPosts && { key: 'failed', title: `${failedPosts} post${failedPosts > 1 ? 's' : ''} did not publish`, detail: 'Open the queue to see why and what to do.', link: '/dashboard/marketing/queue?status=failed' },
    nextWa && { key: 'wa_next', title: `Next WhatsApp campaign: ${(nextWa as any).name}`, detail: `Scheduled ${(nextWa as any).scheduledAt?.toISOString?.() ?? ''}`, link: '/dashboard/marketing/whatsapp' },
  ].filter(Boolean);

  const upcoming = await MarketingPost.find({ workspaceId: ws, isDeleted: false, status: { $in: ['scheduled', 'pending_approval', 'approved', 'draft'] }, scheduledAt: { $gte: new Date() } }).sort({ scheduledAt: 1 }).limit(5).select('title contentType status scheduledAt targets.provider').lean();
  const activity = await MarketingAuditEvent.find({ workspaceId: ws, action: { $in: ['post.published', 'post.approved', 'post.scheduled', 'inbox.lead_created', 'whatsapp.campaign_completed', 'automation.published', 'connection.connected'] } }).sort({ createdAt: -1 }).limit(8).select('action actorName resourceType metadata createdAt').lean();

  const channels = await Promise.all(conns.filter((c: any) => !connectionIds?.length || connectionIds.includes(String(c._id))).map(async (c: any) => ({
    connectionId: String(c._id), provider: c.provider, label: PROVIDER_LABEL[c.provider as keyof typeof PROVIDER_LABEL], accountName: c.displayName, status: c.status, sandbox: !!c.sandbox,
    publishedPosts: await publishedCount(ws, range, [String(c._id)]), engagement: (await metricSum(ws, range, 'engagement', [String(c._id)])).rows ? (await metricSum(ws, range, 'engagement', [String(c._id)])).sum : null,
    freshness: freshness(c.lastSyncedAt),
  })));
  const synced = insightConns.map((c: any) => c.lastSyncedAt).filter(Boolean) as Date[];
  return {
    range: { from: range.from, to: range.to, previousFrom: prev.from, previousTo: prev.to }, kpis, channels, attention, upcoming: upcoming.map((p: any) => ({ id: String(p._id), title: p.title, contentType: p.contentType, status: p.status, scheduledAt: p.scheduledAt, providers: (p.targets ?? []).map((t: any) => t.provider) })),
    activity: activity.map((a: any) => ({ action: a.action, actor: a.actorName || 'System', detail: a.metadata?.title ?? a.metadata?.name ?? a.metadata?.account ?? a.metadata?.provider ?? '', at: a.createdAt })),
    freshness: { insights: synced.length ? freshness(new Date(Math.min(...synced.map((d) => d.getTime())))) : { state: 'never', ageMinutes: null }, accountsWithInsights: insightConns.length, accountsTotal: conns.length },
    warnings: [
      ...(!insightConns.length ? ['Engagement figures need a connected account with insights permission. None is connected, so they are not shown.'] : []),
      ...(deadHooks ? [`${deadHooks} incoming platform event(s) could not be processed. Some inbox or delivery data may be missing.`] : []),
      ...conns.filter((c: any) => c.status === 'needs_reauth').map((c: any) => `${c.displayName} needs reconnecting, so its numbers may be out of date.`),
    ],
  };
}

export async function timeseries(ws: string, range: Range, metric: string, connectionIds?: string[]) {
  const days = dayKeys(range.from, range.to);
  const series: Array<{ key: string; label: string; source: string; points: Array<{ date: string; value: number | null }> }> = [];
  if (metric === 'published_posts') {
    const rows = await MarketingPost.aggregate([{ $match: { workspaceId: oid(ws), isDeleted: false } }, { $unwind: '$targets' }, { $match: { 'targets.status': 'published', 'targets.publishedAt': { $gte: range.from, $lte: range.to }, ...(connectionIds?.length ? { 'targets.connectionId': { $in: connectionIds.map(oid) } } : {}) } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$targets.publishedAt' } }, n: { $sum: 1 } } }]);
    const m = new Map(rows.map((r) => [r._id, r.n]));
    series.push({ key: 'published_posts', label: 'Published posts', source: 'Cubigent', points: days.map((d) => ({ date: d, value: m.get(d) ?? 0 })) });
  } else if (metric === 'conversations') {
    const rows = await MarketingConversation.aggregate([{ $match: { workspaceId: oid(ws), createdAt: { $gte: range.from, $lte: range.to } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, n: { $sum: 1 } } }]);
    const m = new Map(rows.map((r) => [r._id, r.n]));
    series.push({ key: 'conversations', label: 'New conversations', source: 'Cubigent inbox', points: days.map((d) => ({ date: d, value: m.get(d) ?? 0 })) });
  } else if (METRIC_DEFS[metric]) {
    // One line PER PROVIDER: a Facebook "reach" and an Instagram "reach" are not the same number, so they are never summed.
    const f: Record<string, any> = { workspaceId: oid(ws), entityType: 'account', metricDate: { $gte: days[0], $lte: days[days.length - 1] }, [`metrics.${metric}`]: { $exists: true } };
    if (connectionIds?.length) f.connectionId = { $in: connectionIds.map(oid) };
    const rows = await MarketingMetricDaily.find(f).select('provider metricDate metrics sources').lean();
    for (const provider of [...new Set(rows.map((r: any) => r.provider))]) {
      const byDay = new Map(rows.filter((r: any) => r.provider === provider).map((r: any) => [r.metricDate, r.metrics[metric]]));
      const srcField = (rows.find((r: any) => r.provider === provider) as any)?.sources?.[metric];
      series.push({ key: `${metric}:${provider}`, label: `${METRIC_DEFS[metric].label} — ${PROVIDER_LABEL[provider as keyof typeof PROVIDER_LABEL] ?? provider}`, source: `${provider}${srcField ? ` (${srcField})` : ''}`, points: days.map((d) => ({ date: d, value: byDay.has(d) ? (byDay.get(d) as number) : null })) });
    }
  }
  return { metric, definition: METRIC_DEFS[metric]?.description ?? null, series, empty: !series.length || series.every((s) => s.points.every((p) => p.value === null)) };
}

export async function accountSummary(ws: string, range: Range, connectionIds?: string[]) {
  const conns = await MarketingConnection.find({ workspaceId: ws, status: { $ne: 'disconnected' }, ...(connectionIds?.length ? { _id: { $in: connectionIds } } : {}) }).lean();
  const rows = [];
  for (const c of conns as any[]) {
    const agg = await MarketingMetricDaily.find({ workspaceId: ws, connectionId: c._id, entityType: 'account', metricDate: { $gte: range.from.toISOString().slice(0, 10), $lte: range.to.toISOString().slice(0, 10) } }).select('metrics sources').lean();
    const totals: Record<string, { value: number; source: string }> = {};
    for (const d of agg as any[]) for (const [k, v] of Object.entries(d.metrics as Record<string, number>)) { totals[k] = { value: (totals[k]?.value ?? 0) + v, source: d.sources?.[k] ?? k }; }
    rows.push({ connectionId: String(c._id), provider: c.provider, accountName: c.displayName, sandbox: !!c.sandbox, status: c.status, published: await publishedCount(ws, range, [String(c._id)]), metrics: Object.entries(totals).map(([k, t]) => ({ key: k, label: METRIC_DEFS[k]?.label ?? k, value: t.value, providerField: t.source, definition: METRIC_DEFS[k]?.description ?? '' })), freshness: freshness(c.lastSyncedAt), warning: c.sandbox ? 'Sandbox account — no platform insights exist.' : !agg.length ? 'No insights have been synced for this account in this range.' : (c.metadata?.insightsUnavailable?.length ? `The platform did not provide: ${c.metadata.insightsUnavailable.join(', ')}.` : null) });
  }
  return { range, accounts: rows, note: 'Figures from different platforms use different definitions and are shown side by side, never added together.' };
}

export async function postAnalytics(ws: string, postId: string) {
  const post = await MarketingPost.findOne({ _id: postId, workspaceId: ws, isDeleted: false }).lean();
  if (!post) return null;
  return { id: String((post as any)._id), title: (post as any).title, targets: (post as any).targets.map((t: any) => ({ provider: t.provider, status: t.status, publishedAt: t.publishedAt ?? null, providerPostId: t.providerPostId ?? null, metrics: null, metricsNote: 'Per-post platform metrics are not synced yet; account-level insights are available under Analytics.' })) };
}

export async function campaignAnalytics(ws: string, campaignId: string) {
  const posts = await MarketingPost.aggregate([{ $match: { workspaceId: oid(ws), campaignId: oid(campaignId), isDeleted: false } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const wa = await MarketingWhatsAppCampaign.find({ workspaceId: ws, marketingCampaignId: campaignId, isDeleted: false }).select('name status counts').lean();
  const leads = await MarketingAttribution.aggregate([{ $match: { workspaceId: oid(ws), campaignId: oid(campaignId) } }, { $group: { _id: '$method', n: { $sum: 1 } } }]);
  return { posts: Object.fromEntries(posts.map((p) => [p._id, p.n])), whatsapp: wa.map((w: any) => ({ id: String(w._id), name: w.name, status: w.status, sent: w.counts.sent, delivered: w.counts.delivered, replied: w.counts.replied })), attributedLeads: Object.fromEntries(leads.map((l) => [l._id, l.n])), attributionNote: 'deterministic = a click or conversation we can point at; modeled = inferred; unknown = no touch identified. Website analytics are not connected.' };
}

export async function exportAnalyticsCsv(ws: string, range: Range, connectionIds?: string[]) {
  const header = ['date', 'provider', 'account', 'metric', 'value', 'provider_field', 'source'];
  const conns = await MarketingConnection.find({ workspaceId: ws, ...(connectionIds?.length ? { _id: { $in: connectionIds } } : {}) }).select('displayName').lean();
  const names = new Map(conns.map((c: any) => [String(c._id), c.displayName]));
  const rows = await MarketingMetricDaily.find({ workspaceId: ws, entityType: 'account', metricDate: { $gte: range.from.toISOString().slice(0, 10), $lte: range.to.toISOString().slice(0, 10) }, ...(connectionIds?.length ? { connectionId: { $in: connectionIds } } : {}) }).sort({ metricDate: 1 }).limit(50_000).lean();
  const out: any[][] = [];
  for (const r of rows as any[]) for (const [k, v] of Object.entries(r.metrics as Record<string, number>)) out.push([r.metricDate, r.provider, names.get(String(r.connectionId)) ?? '', METRIC_DEFS[k]?.label ?? k, v, r.sources?.[k] ?? '', 'platform insights']);
  return { header, rows: out };
}

// ── Insight sync (job) ──────────────────────────────────────────────────────
export async function syncInsights(opts: { limit?: number } = {}): Promise<{ synced: number; failed: number; skipped: number }> {
  const out = { synced: 0, failed: 0, skipped: 0 };
  const stale = new Date(Date.now() - 6 * 3_600_000);
  const conns = await MarketingConnection.find({ status: 'connected', sandbox: false, $or: [{ lastSyncedAt: null }, { lastSyncedAt: { $lte: stale } }] }).limit(opts.limit ?? 25);
  for (const c of conns) {
    const ws = String(c.workspaceId);
    try {
      const x = await adapterContext(ws, c._id as any, { need: 'read_insights' });
      if (!x.adapter.syncInsights) { out.skipped++; continue; }
      const from = c.lastSyncedAt ? new Date(Date.now() - 7 * 86_400_000) : new Date(Date.now() - 30 * 86_400_000);
      const res = await x.adapter.syncInsights(x.ctx, { from, to: new Date() });
      const { days, unmapped } = normalizeInsights(c.provider, res.rows);
      for (const d of days) await MarketingMetricDaily.updateOne({ workspaceId: ws, provider: c.provider, entityType: 'account', entityId: c.providerAccountId, metricDate: d.metricDate }, { $set: { connectionId: c._id, metrics: d.metrics, sources: d.sources, apiVersion: res.apiVersion, fetchedAt: new Date() } }, { upsert: true });
      await MarketingConnection.updateOne({ _id: c._id }, { $set: { 'metadata.insightsUnavailable': [...new Set([...res.unavailable, ...unmapped])] } });
      await markSynced(c._id as any); out.synced++;
    } catch (e: any) {
      out.failed++;
      if (e instanceof ProviderHttpError) { const k = classifyProviderFailure({ ...e.failure, idempotentCall: true }); if (k.failureClass === 'auth' || k.failureClass === 'permission') await markNeedsReauth(c._id as any, k.safeMessage); }
      console.error('[marketing/insights] sync failed', c.provider, String(e?.message).slice(0, 150));
    }
  }
  return out;
}

export { safeRate, getAdapter, recordAudit, systemCtx };
