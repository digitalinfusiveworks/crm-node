// Popup Forms analytics (handover §19, §29). Every number here comes from
// PopupEvent, grouped by fields that were stamped at write time (dateKey,
// referrerHost, pagePath, device…), so each breakdown is one $match + $group
// — no date math or $lookup in the pipeline.

import mongoose from 'mongoose';
import PopupEvent from '../models/PopupEvent';
import PopupForm from '../models/PopupForm';
import PopupCampaign from '../models/PopupCampaign';
import { conversionRate, istDateKey } from '../config/popupForms';

export interface AnalyticsFilter {
  workspaceId: string;
  popupId?: string;
  campaignId?: string;
  from?: string; // YYYY-MM-DD
  to?: string;   // YYYY-MM-DD
  device?: string;
  source?: string;     // referrer host, or 'direct'
  utmSource?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const oid = (v: string) => new mongoose.Types.ObjectId(v);

export function resolveRange(from?: string, to?: string): { from: string; to: string } {
  const today = istDateKey();
  const end = to && DATE_RE.test(to) ? to : today;
  let start = from && DATE_RE.test(from) ? from : '';
  if (!start) {
    const d = new Date(`${end}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 29);
    start = d.toISOString().slice(0, 10);
  }
  return start <= end ? { from: start, to: end } : { from: end, to: start };
}

export function buildEventMatch(f: AnalyticsFilter) {
  const range = resolveRange(f.from, f.to);
  const match: Record<string, any> = {
    workspaceId: oid(f.workspaceId),
    dateKey: { $gte: range.from, $lte: range.to },
  };
  if (f.popupId && mongoose.isValidObjectId(f.popupId)) match.popupId = oid(f.popupId);
  if (f.campaignId && mongoose.isValidObjectId(f.campaignId)) match.campaignId = oid(f.campaignId);
  if (f.device) match.device = f.device;
  if (f.source) match.referrerHost = f.source === 'direct' ? '' : f.source;
  if (f.utmSource) match.utmSource = f.utmSource === '(none)' ? '' : f.utmSource;
  return { match, range };
}

type Counts = Record<string, number>;

async function groupBy(match: Record<string, any>, field: string | null): Promise<Map<string, Counts>> {
  const rows = await PopupEvent.aggregate([
    { $match: match },
    { $group: { _id: { k: field ? `$${field}` : 'all', t: '$eventType' }, n: { $sum: 1 } } },
  ]);
  const out = new Map<string, Counts>();
  for (const r of rows) {
    const key = r._id.k === null || r._id.k === undefined ? '' : String(r._id.k);
    const c = out.get(key) || {};
    c[r._id.t] = (c[r._id.t] || 0) + r.n;
    out.set(key, c);
  }
  return out;
}

function kpisFrom(c: Counts) {
  const views = c.viewed || 0;
  const engaged = c.engaged || 0;
  const formStarts = c.form_started || 0;
  const submissions = c.submitted || 0;
  const closes = c.closed || 0;
  const abandons = c.abandoned || 0;
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
  return {
    views,
    interactions: engaged,
    formStarts,
    submissions,
    closes,
    abandons,
    conversionRate: conversionRate(views, submissions),
    engagementRate: pct(engaged, views),
    // Abandonment = started the form but didn't submit. Explicit `abandoned`
    // events (sent on close/unload) can undercount when a tab is killed, so
    // use the larger of the two signals.
    abandonmentRate: pct(Math.max(abandons, Math.max(0, formStarts - submissions)), formStarts),
    closeRate: pct(closes, views),
  };
}

function breakdownRows(map: Map<string, Counts>, labelFor: (k: string) => string, limit = 10) {
  return [...map.entries()]
    .map(([key, c]) => {
      const k = kpisFrom(c);
      return { key, label: labelFor(key), views: k.views, interactions: k.interactions, formStarts: k.formStarts, submissions: k.submissions, conversionRate: k.conversionRate };
    })
    .sort((a, b) => b.views - a.views || b.submissions - a.submissions)
    .slice(0, limit);
}

function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end && days.length < 400) {
    days.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return days;
}

export async function getAnalytics(f: AnalyticsFilter) {
  const { match, range } = buildEventMatch(f);

  const [total, byDate, byPopup, byCampaign, byPage, byDevice, byBrowser, bySource, byUtmSource, byUtmCampaign, byVisitor] = await Promise.all([
    groupBy(match, null),
    groupBy(match, 'dateKey'),
    groupBy(match, 'popupId'),
    groupBy(match, 'campaignId'),
    groupBy(match, 'pagePath'),
    groupBy(match, 'device'),
    groupBy(match, 'browser'),
    groupBy(match, 'referrerHost'),
    groupBy(match, 'utmSource'),
    groupBy(match, 'utmCampaign'),
    groupBy(match, 'visitorType'),
  ]);

  const popupIds = [...byPopup.keys()].filter((k) => mongoose.isValidObjectId(k));
  const campaignIds = [...byCampaign.keys()].filter((k) => mongoose.isValidObjectId(k));
  const [popups, campaigns] = await Promise.all([
    PopupForm.find({ _id: { $in: popupIds }, workspaceId: f.workspaceId }).select('name').lean(),
    PopupCampaign.find({ _id: { $in: campaignIds }, workspaceId: f.workspaceId }).select('name').lean(),
  ]);
  const popupName = new Map(popups.map((p: any) => [String(p._id), p.name]));
  const campaignName = new Map(campaigns.map((c: any) => [String(c._id), c.name]));

  const kpis = kpisFrom(total.get('all') || {});
  const timeseries = eachDay(range.from, range.to).map((date) => {
    const c = byDate.get(date) || {};
    return {
      date,
      views: c.viewed || 0,
      interactions: c.engaged || 0,
      formStarts: c.form_started || 0,
      submissions: c.submitted || 0,
      closes: c.closed || 0,
    };
  });

  return {
    range,
    kpis,
    funnel: [
      { step: 'viewed', label: 'Popup viewed', count: kpis.views },
      { step: 'engaged', label: 'Popup engaged', count: kpis.interactions },
      { step: 'form_started', label: 'Form started', count: kpis.formStarts },
      { step: 'submitted', label: 'Form submitted', count: kpis.submissions },
    ],
    timeseries,
    breakdowns: {
      popup: breakdownRows(byPopup, (k) => popupName.get(k) || 'Deleted popup'),
      campaign: breakdownRows(byCampaign, (k) => (k ? campaignName.get(k) || 'Deleted campaign' : 'No campaign')),
      page: breakdownRows(byPage, (k) => k || '(unknown)'),
      device: breakdownRows(byDevice, (k) => (k ? k[0].toUpperCase() + k.slice(1) : 'Unknown')),
      browser: breakdownRows(byBrowser, (k) => k || 'Unknown'),
      source: breakdownRows(bySource, (k) => k || 'Direct'),
      utmSource: breakdownRows(byUtmSource, (k) => k || '(none)'),
      utmCampaign: breakdownRows(byUtmCampaign, (k) => k || '(none)'),
      visitorType: breakdownRows(byVisitor, (k) => (k === 'new' ? 'New visitors' : k === 'returning' ? 'Returning visitors' : 'Unknown')),
    },
  };
}
