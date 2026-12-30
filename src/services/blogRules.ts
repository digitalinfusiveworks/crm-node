/**
 * Small pure helpers shared by the blog controllers. No database, no network,
 * so each rule can be tested on its own.
 */

/** Slugs that would collide with fixed API routes (/api/blog/admin, /api/blog/categories). */
export const RESERVED_SLUGS = new Set(['admin', 'categories']);
export const isReservedSlug = (slug: string): boolean => RESERVED_SLUGS.has(slug);

/** Public blog responses may be cached for a minute (then served stale while refreshing). */
export const PUBLIC_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';

/** Escape user text before it goes into a $regex, so "(a+)+$" is searched literally and cannot make a slow query. */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A query-string value as a trimmed, length-capped string, or undefined.
 * Express can hand us arrays (?tag=a&tag=b); those are ignored rather than trusted.
 */
export function cleanQueryString(value: unknown, max = 100): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.trim().slice(0, max);
  return t || undefined;
}

/** Integer query param with default and bounds. "abc" or "" fall back to the default instead of becoming NaN. */
export function clampInt(value: unknown, def: number, min: number, max: number): number {
  const n = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** A schedule further away than this is almost certainly a typo in the year. */
export const MAX_SCHEDULE_DAYS = 730;

export type ScheduleResult = { ok: true; date: Date } | { ok: false; message: string };

/** A scheduled post needs a real date that is still in the future. */
export function parseScheduledAt(input: unknown, now: Date = new Date()): ScheduleResult {
  if (input === undefined || input === null || input === '') {
    return { ok: false, message: 'scheduledAt is required when status is "scheduled"' };
  }
  if (!(input instanceof Date) && typeof input !== 'string' && typeof input !== 'number') {
    return { ok: false, message: 'scheduledAt is not a valid date' };
  }
  const date = new Date(input as any);
  if (Number.isNaN(date.getTime())) return { ok: false, message: 'scheduledAt is not a valid date' };
  if (date.getTime() <= now.getTime()) {
    return { ok: false, message: 'scheduledAt must be in the future. To publish now, use status "published".' };
  }
  if (date.getTime() > now.getTime() + MAX_SCHEDULE_DAYS * 24 * 3600 * 1000) {
    return { ok: false, message: 'scheduledAt is more than 2 years away. Check the year.' };
  }
  return { ok: true, date };
}

/**
 * Filter for "related posts": same category or a shared tag.
 * Returns null when the post has neither, so we never build a clause like
 * { category: undefined }, which matches every uncategorised post.
 */
export function buildRelatedFilter(post: { _id: unknown; category?: any; tags?: string[] | null }): Record<string, any> | null {
  const clauses: Record<string, any>[] = [];
  const categoryId = post.category && typeof post.category === 'object' && post.category._id ? post.category._id : post.category;
  if (categoryId) clauses.push({ category: categoryId });
  const tags = (post.tags || []).filter(Boolean);
  if (tags.length) clauses.push({ tags: { $in: tags } });
  if (clauses.length === 0) return null;
  return { status: 'published', _id: { $ne: post._id }, $or: clauses };
}
