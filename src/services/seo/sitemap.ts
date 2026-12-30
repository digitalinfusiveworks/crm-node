import * as cheerio from 'cheerio';
import { safeFetch, SafeFetchOptions } from './safeFetch';

const normalize = (u: string): string => {
  try {
    const x = new URL(u);
    return `${x.hostname.replace(/^www\./i, '').toLowerCase()}${x.pathname.replace(/\/+$/, '') || '/'}${x.search}`;
  } catch { return u; }
};

export const sitemapKey = normalize;

export interface SitemapData { urls: Set<string>; sources: string[]; truncated: boolean }

const CACHE_MS = 5 * 60 * 1000;
const cache = new Map<string, { at: number; data: SitemapData | null }>();
const MAX_URLS = 50_000;
const MAX_CHILDREN = 5;

/** Parse one sitemap or sitemap index document. */
export function parseSitemapXml(xml: string): { urls: string[]; children: string[] } {
  const $ = cheerio.load(xml, { xmlMode: true });
  const urls = $('urlset > url > loc').toArray().map((e) => $(e).text().trim()).filter(Boolean);
  const children = $('sitemapindex > sitemap > loc').toArray().map((e) => $(e).text().trim()).filter(Boolean);
  return { urls, children };
}

/**
 * Every URL the site's sitemap(s) list, or null when no sitemap could be read (so the check reports
 * "not checked" rather than wrongly saying the page is missing). Cached for a few minutes: a bulk audit
 * of 200 pages should fetch the sitemap once, not 200 times.
 */
export async function loadSitemap(origin: string, hintedUrls: string[], fetchOpts: SafeFetchOptions): Promise<SitemapData | null> {
  const hit = cache.get(origin);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const queue = [...new Set([...hintedUrls, `${origin}/sitemap.xml`])];
  const urls = new Set<string>();
  const sources: string[] = [];
  let truncated = false;
  let fetchedChildren = 0;
  while (queue.length && sources.length < MAX_CHILDREN + 2) {
    const next = queue.shift()!;
    const res = await safeFetch(next, { ...fetchOpts, accept: 'application/xml,text/xml;q=0.9,*/*;q=0.5', maxBytes: 8 * 1024 * 1024 });
    if (!res.ok || res.status !== 200 || !/<(urlset|sitemapindex)[\s>]/i.test(res.body)) continue;
    sources.push(next);
    const { urls: found, children } = parseSitemapXml(res.body);
    for (const u of found) { if (urls.size >= MAX_URLS) { truncated = true; break; } urls.add(normalize(u)); }
    for (const c of children) { if (fetchedChildren < MAX_CHILDREN) { fetchedChildren++; queue.push(c); } }
  }
  const data = sources.length ? { urls, sources, truncated } : null;
  cache.set(origin, { at: Date.now(), data });
  return data;
}

export function clearSitemapCache(): void { cache.clear(); }
