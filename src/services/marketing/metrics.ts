/**
 * Metric model (handover §12). Raw provider metrics and normalised metrics stay
 * separate: every normalised value remembers the provider field it came from, and
 * metrics whose definitions differ are NOT merged into one number.
 */
export interface MetricDef { key: string; label: string; unit: 'count' | 'percent' | 'currency'; description: string; /** Metrics sharing a group are comparable across providers. */ group: string }

export const METRIC_DEFS: Record<string, MetricDef> = {
  impressions: { key: 'impressions', label: 'Impressions', unit: 'count', group: 'reach', description: 'Times content was displayed. One person can generate several.' },
  reach: { key: 'reach', label: 'Reach', unit: 'count', group: 'reach', description: 'Unique accounts that saw the content, as each platform defines it.' },
  sessions: { key: 'sessions', label: 'Website sessions', unit: 'count', group: 'website', description: 'Visits to your website as Google Analytics counts them.' },
  users: { key: 'users', label: 'Website users', unit: 'count', group: 'website', description: 'People who visited your website, as Google Analytics counts them.' },
  conversions: { key: 'conversions', label: 'Conversions (key events)', unit: 'count', group: 'website', description: 'Key events recorded by Google Analytics on your website.' },
  views: { key: 'views', label: 'Views', unit: 'count', group: 'reach', description: 'Views as each platform defines them (videos, reels, posts).' },
  engagement: { key: 'engagement', label: 'Engagement', unit: 'count', group: 'engagement', description: 'Reactions, comments, shares and saves combined — each platform counts differently.' },
  likes: { key: 'likes', label: 'Likes / reactions', unit: 'count', group: 'engagement', description: 'Likes or reactions.' },
  comments: { key: 'comments', label: 'Comments', unit: 'count', group: 'engagement', description: 'Comments on posts.' },
  shares: { key: 'shares', label: 'Shares', unit: 'count', group: 'engagement', description: 'Shares or reposts.' },
  clicks: { key: 'clicks', label: 'Clicks', unit: 'count', group: 'traffic', description: 'Link clicks reported by the platform.' },
  followers: { key: 'followers', label: 'Followers', unit: 'count', group: 'audience', description: 'Follower count at the end of the day.' },
};

/** Provider field → normalised metric. Anything not listed is reported as "unmapped", never guessed. */
export const PROVIDER_FIELD_MAP: Record<string, Record<string, string>> = {
  facebook: {
    page_impressions: 'impressions', page_impressions_unique: 'reach', page_post_engagements: 'engagement',
    page_consumptions: 'clicks', page_fans: 'followers', page_video_views: 'views',
  },
  instagram: {
    impressions: 'impressions', reach: 'reach', views: 'views', total_interactions: 'engagement',
    likes: 'likes', comments: 'comments', shares: 'shares', follower_count: 'followers',
  },
  google_analytics: { sessions: 'sessions', totalUsers: 'users', keyEvents: 'conversions', conversions: 'conversions' },
  sandbox: {
    impressions: 'impressions', reach: 'reach', engagement: 'engagement', clicks: 'clicks', views: 'views',
  },
};

export interface RawInsight { field: string; value: number; date: string }
export interface NormalizedDay { metricDate: string; metrics: Record<string, number>; sources: Record<string, string> }

/** Group raw insight rows by day, mapping each provider field. Unknown fields are returned, not dropped silently. */
export function normalizeInsights(provider: string, rows: RawInsight[]): { days: NormalizedDay[]; unmapped: string[] } {
  const map = PROVIDER_FIELD_MAP[provider] ?? {};
  const byDay = new Map<string, NormalizedDay>();
  const unmapped = new Set<string>();
  for (const r of rows) {
    if (!Number.isFinite(r.value) || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
    const key = map[r.field];
    if (!key) { unmapped.add(r.field); continue; }
    const day = byDay.get(r.date) ?? { metricDate: r.date, metrics: {}, sources: {} };
    day.metrics[key] = (day.metrics[key] ?? 0) + r.value;
    day.sources[key] = r.field;
    byDay.set(r.date, day);
  }
  return { days: [...byDay.values()].sort((a, b) => (a.metricDate < b.metricDate ? -1 : 1)), unmapped: [...unmapped] };
}

export function dayKeys(from: Date, to: Date): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  while (d.getTime() <= end && out.length < 732) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

/** Percentage change vs the previous period; null (not 0, not Infinity) when there is nothing to compare to. */
export function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}
export const safeRate = (num: number, den: number): number | null => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);

export function previousPeriod(from: Date, to: Date): { from: Date; to: Date } {
  const span = to.getTime() - from.getTime();
  return { from: new Date(from.getTime() - span - 1), to: new Date(from.getTime() - 1) };
}

export function freshness(lastSyncedAt: Date | null | undefined, now: Date = new Date(), staleAfterMinutes = 180): { state: 'fresh' | 'stale' | 'never'; ageMinutes: number | null } {
  if (!lastSyncedAt) return { state: 'never', ageMinutes: null };
  const age = Math.max(0, Math.round((now.getTime() - lastSyncedAt.getTime()) / 60_000));
  return { state: age > staleAfterMinutes ? 'stale' : 'fresh', ageMinutes: age };
}

/** Parse and bound a date range from query params. Default: last 30 days; maximum 12 months. */
export function parseRange(fromRaw: unknown, toRaw: unknown, now: Date = new Date()): { from: Date; to: Date } {
  const to = toRaw ? new Date(String(toRaw)) : now;
  const from = fromRaw ? new Date(String(fromRaw)) : new Date(to.getTime() - 30 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) throw new Error('Invalid date range');
  if (to.getTime() - from.getTime() > 366 * 86_400_000) throw new Error('Date range is limited to 12 months');
  return { from, to };
}
