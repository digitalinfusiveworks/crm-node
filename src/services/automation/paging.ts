/**
 * Page-number pagination for the CRM Automation list endpoints.
 *
 * A list is "paged" only when the caller sends `?page=`. Older callers (the workflow builder's template picker, the
 * campaign editor) send no page and keep getting the whole list up to the old cap, so nothing that exists breaks.
 * A paged reply adds `{ page, limit, total, pages }` next to `items`.
 */
export interface PageRequest { paged: boolean; page: number; limit: number }
export interface PageMeta { page: number; limit: number; total: number; pages: number }

const int = (v: unknown): number => { const n = Math.floor(Number(Array.isArray(v) ? v[0] : v)); return Number.isFinite(n) ? n : NaN; };

/** Read ?page=&limit= from a query. Bad or missing values fall back; limit is clamped to 1…maxLimit. */
export function parsePaging(query: Record<string, unknown> | undefined, opts: { defaultLimit?: number; maxLimit?: number } = {}): PageRequest {
  const { defaultLimit = 12, maxLimit = 100 } = opts;
  const q = query || {};
  const paged = q.page !== undefined && q.page !== '';
  const page = Math.min(Math.max(int(q.page) || 1, 1), 1_000_000);
  const raw = int(q.limit);
  const limit = Math.min(Math.max(Number.isFinite(raw) && raw > 0 ? raw : defaultLimit, 1), maxLimit);
  return { paged, page, limit };
}

export const pageCount = (total: number, limit: number): number => Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, limit)));

/** Build the reply metadata; a page past the end is pulled back to the last real page. */
export function pageMeta(total: number, page: number, limit: number): PageMeta {
  const pages = pageCount(total, limit);
  return { page: Math.min(Math.max(1, page), pages), limit, total: Math.max(0, total), pages };
}

/**
 * Run a paged (or legacy, unpaged) find on a Mongoose model.
 * Paged: count, clamp the page, then skip/limit. Unpaged: the old behaviour — newest first, capped at `legacyCap`.
 */
export async function paginate<T = any>(
  model: { countDocuments(f: any): any; find(f: any): any },
  filter: Record<string, any>,
  sort: Record<string, 1 | -1>,
  req: PageRequest,
  legacyCap: number,
): Promise<{ rows: T[]; meta: PageMeta | null }> {
  if (!req.paged) return { rows: await model.find(filter).sort(sort).limit(legacyCap).lean(), meta: null };
  const total: number = await model.countDocuments(filter);
  const meta = pageMeta(total, req.page, req.limit);
  const rows: T[] = total === 0 ? [] : await model.find(filter).sort(sort).skip((meta.page - 1) * meta.limit).limit(meta.limit).lean();
  return { rows, meta };
}
