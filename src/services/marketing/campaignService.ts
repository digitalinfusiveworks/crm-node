import mongoose from 'mongoose';
import MarketingAttribution from '../../models/MarketingAttribution';
import MarketingCampaign, { CAMPAIGN_OBJECTIVES, CAMPAIGN_STATUSES, CampaignStatus, IMarketingCampaign } from '../../models/MarketingCampaign';
import MarketingPost from '../../models/MarketingPost';
import MarketingSegment from '../../models/MarketingSegment';
import MarketingWhatsAppCampaign from '../../models/MarketingWhatsAppCampaign';
import { AuditCtx, recordAudit } from './auditService';
import { fail, notFound } from './errors';
import { assertTimezone } from './postRules';
import { getSettings } from './settingsService';
import { appendUtm, slugUtm } from './utm';
import { date, int, isObject, oneOf, optObjectId, str, strArr } from './validate';

const nameKey = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');
const NEXT: Record<CampaignStatus, CampaignStatus[]> = { draft: ['scheduled', 'active', 'archived'], scheduled: ['active', 'paused', 'draft', 'archived'], active: ['paused', 'completed', 'archived'], paused: ['active', 'completed', 'archived'], completed: ['archived'], archived: ['draft'] };

export async function loadCampaign(ws: string, id: string): Promise<IMarketingCampaign> {
  if (!mongoose.isValidObjectId(id)) return notFound('Campaign');
  return (await MarketingCampaign.findOne({ _id: id, workspaceId: ws, isDeleted: false })) ?? notFound('Campaign');
}

function parseUtmFields(raw: unknown) {
  if (!isObject(raw)) return undefined;
  const o: Record<string, string> = {};
  for (const k of ['source', 'medium', 'campaign', 'content', 'term']) if (raw[k] !== undefined) o[k] = slugUtm(str(raw[k], `utm.${k}`, { required: false, max: 100 }));
  return o;
}

export async function saveCampaign(ctx: AuditCtx, id: string | null, raw: any): Promise<IMarketingCampaign> {
  if (!isObject(raw)) return fail('VALIDATION_ERROR', 'Send the campaign details.');
  const existing = id ? await loadCampaign(ctx.workspaceId, id) : null;
  if (existing && typeof raw.version === 'number' && raw.version !== existing.version) return fail('VERSION_CONFLICT', 'Someone else changed this campaign. Reload to see their changes.');
  const settings = await getSettings(ctx.workspaceId);
  const c = existing ?? new MarketingCampaign({ workspaceId: ctx.workspaceId, createdBy: ctx.actor!.id, timezone: settings.timezone });
  if (raw.name !== undefined || !existing) { c.name = str(raw.name, 'name', { max: 160 }); c.nameKey = nameKey(c.name); }
  if (raw.objective !== undefined) c.objective = oneOf(raw.objective, CAMPAIGN_OBJECTIVES, 'objective');
  if (raw.description !== undefined) c.description = str(raw.description, 'description', { required: false, max: 1000 });
  if (raw.channels !== undefined) c.channels = strArr(raw.channels, 'channels', { max: 12, itemMax: 30 });
  if (raw.audienceId !== undefined) { const a = optObjectId(raw.audienceId, 'audienceId'); if (a && !(await MarketingSegment.exists({ _id: a, workspaceId: ctx.workspaceId, isDeleted: false }))) return fail('RESOURCE_NOT_FOUND', 'Audience not found.'); c.audienceId = a as any; }
  if (raw.startDate !== undefined) c.startDate = date(raw.startDate, 'startDate', false);
  if (raw.endDate !== undefined) c.endDate = date(raw.endDate, 'endDate', false);
  if (c.startDate && c.endDate && c.endDate < c.startDate) return fail('VALIDATION_ERROR', 'The end date is before the start date.', { field: 'endDate' });
  if (raw.timezone !== undefined) c.timezone = assertTimezone(str(raw.timezone, 'timezone', { max: 64 }));
  if (raw.budget !== undefined) c.budget = raw.budget === null ? null : { amountMinor: int(raw.budget.amountMinor, 'budget.amountMinor', { min: 0, max: 1e12 }), currency: str(raw.budget.currency, 'budget.currency', { min: 3, max: 3 }).toUpperCase(), spentMinor: existing?.budget?.spentMinor ?? 0 };
  const utm = parseUtmFields(raw.utm); if (utm) c.utm = { ...c.utm, ...utm };
  if (raw.tags !== undefined) c.tags = strArr(raw.tags, 'tags', { max: 20, itemMax: 40 });
  if (raw.status !== undefined && existing && raw.status !== existing.status) {
    const to = oneOf(raw.status, CAMPAIGN_STATUSES, 'status');
    if (!NEXT[existing.status].includes(to)) return fail('INVALID_STATE', `A campaign that is ${existing.status} cannot become ${to}.`);
    c.status = to;
  }
  c.version = existing ? c.version + 1 : 1;
  await c.save();
  await recordAudit(ctx, existing ? 'campaign.updated' : 'campaign.created', 'campaign', c._id, { name: c.name, status: c.status });
  return c;
}

export async function deleteCampaign(ctx: AuditCtx, id: string): Promise<void> {
  const c = await loadCampaign(ctx.workspaceId, id);
  const live = await MarketingPost.countDocuments({ workspaceId: ctx.workspaceId, campaignId: c._id, isDeleted: false, status: { $in: ['scheduled', 'publishing', 'pending_approval', 'approved'] } });
  if (live) return fail('INVALID_STATE', `${live} post(s) in this campaign are waiting to publish. Cancel them or archive the campaign instead.`, { posts: live });
  c.isDeleted = true; await c.save();
  await recordAudit(ctx, 'campaign.deleted', 'campaign', c._id, { name: c.name });
}
export async function duplicateCampaign(ctx: AuditCtx, id: string) {
  const src = await loadCampaign(ctx.workspaceId, id);
  let name = `${src.name} (copy)`; let i = 2;
  while (await MarketingCampaign.exists({ workspaceId: ctx.workspaceId, nameKey: nameKey(name), isDeleted: false })) name = `${src.name} (copy ${i++})`;
  return saveCampaign(ctx, null, { name, objective: src.objective, description: src.description, channels: src.channels, audienceId: src.audienceId ? String(src.audienceId) : null, utm: src.utm, tags: src.tags, timezone: src.timezone });
}

export async function listCampaigns(ws: string, f: { status?: string; q?: string; limit: number }) {
  const q: Record<string, any> = { workspaceId: ws, isDeleted: false };
  if (f.status && (CAMPAIGN_STATUSES as readonly string[]).includes(f.status)) q.status = f.status;
  if (f.q?.trim()) q.nameKey = new RegExp(f.q.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 80));
  const rows = await MarketingCampaign.find(q).sort({ createdAt: -1 }).limit(f.limit);
  const ids = rows.map((r) => r._id);
  const [posts, wa, leads] = await Promise.all([
    MarketingPost.aggregate([{ $match: { workspaceId: new mongoose.Types.ObjectId(ws), campaignId: { $in: ids }, isDeleted: false } }, { $group: { _id: { c: '$campaignId', s: '$status' }, n: { $sum: 1 } } }]),
    MarketingWhatsAppCampaign.aggregate([{ $match: { workspaceId: new mongoose.Types.ObjectId(ws), marketingCampaignId: { $in: ids }, isDeleted: false } }, { $group: { _id: '$marketingCampaignId', sent: { $sum: '$counts.sent' }, delivered: { $sum: '$counts.delivered' } } }]),
    MarketingAttribution.aggregate([{ $match: { workspaceId: new mongoose.Types.ObjectId(ws), campaignId: { $in: ids }, leadId: { $ne: null } } }, { $group: { _id: '$campaignId', n: { $sum: 1 } } }]),
  ]);
  return rows.map((c) => ({
    ...publicCampaign(c),
    stats: { posts: posts.filter((p) => String(p._id.c) === String(c._id)).reduce((a, p) => a + p.n, 0), published: posts.find((p) => String(p._id.c) === String(c._id) && p._id.s === 'published')?.n ?? 0, whatsappSent: wa.find((w) => String(w._id) === String(c._id))?.sent ?? 0, leads: leads.find((l) => String(l._id) === String(c._id))?.n ?? 0 },
  }));
}
export const publicCampaign = (c: IMarketingCampaign) => ({ id: String(c._id), name: c.name, objective: c.objective, description: c.description ?? '', channels: c.channels, audienceId: c.audienceId ? String(c.audienceId) : null, status: c.status, startDate: c.startDate ?? null, endDate: c.endDate ?? null, timezone: c.timezone, budget: c.budget ?? null, utm: c.utm ?? {}, tags: c.tags, version: c.version, createdAt: c.createdAt, updatedAt: c.updatedAt });

/** Tracked-link builder: keeps the URL's own query and fragment, never overwrites a UTM the author set. */
export async function buildTrackedLink(ws: string, raw: any) {
  const url = str(raw?.url, 'url', { max: 2000 });
  let parsed: URL; try { parsed = new URL(url); } catch { return fail('VALIDATION_ERROR', 'Enter a full link starting with https://', { field: 'url' }); }
  if (!['http:', 'https:'].includes(parsed.protocol)) return fail('VALIDATION_ERROR', 'Only http and https links can be tracked.', { field: 'url' });
  const camp = raw?.campaignId ? await loadCampaign(ws, String(raw.campaignId)) : null;
  const utm = { ...(camp?.utm ?? {}), ...(parseUtmFields(raw?.utm) ?? {}) } as any;
  if (!utm.source) utm.source = 'social'; if (!utm.medium) utm.medium = 'social'; if (!utm.campaign && camp) utm.campaign = camp.name;
  return { url: appendUtm(url, utm), utm: Object.fromEntries(Object.entries(utm).filter(([, v]) => v).map(([k, v]) => [k, slugUtm(String(v))])) };
}
