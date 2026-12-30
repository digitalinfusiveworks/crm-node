import BlogPost from '../models/BlogPost';
import GlossaryTerm from '../models/GlossaryTerm';
import { SEO_PAGES } from '../config/seoInventory';
import { TOOL_CATALOG, TOOL_CATEGORIES, TOOL_HUB_SLUGS } from '../config/toolCatalog';
import { PUBLIC_ORIGIN } from './seoVisibility/config';
import { getDoc } from './seoVisibility/service';
import { eligiblePagePaths, etagOf } from './seoVisibility/build';

/**
 * Data behind the human-readable site directory (https://cubigent.com/sitemap): every public page, free tool,
 * blog post and glossary term, grouped by category. It reads the same sources as the XML sitemaps (published
 * config + database), so the two can never disagree about what is live.
 *
 * Items are compact `[label, slug]` tuples because the blog and glossary lists run to hundreds of rows.
 */
export type DirectoryItem = [label: string, slug: string];
export interface DirectoryGroup { name: string; slug: string; hubPath: string | null; items: DirectoryItem[] }
export interface DirectorySection { hubPath: string; groups: DirectoryGroup[]; total: number }

export interface SiteDirectory {
  origin: string;
  generatedAt: string;
  totals: { pages: number; tools: number; blogs: number; glossary: number; all: number };
  pages: Array<{ title: string; path: string }>;
  tools: DirectorySection & { basePath: string };
  blogs: DirectorySection & { basePath: string };
  glossary: DirectorySection & { basePath: string };
}

const TOOLS_BASE = '/resources/free-tools/';
const UNCATEGORISED = { name: 'General', slug: '' };

/** "About Cubigent | One Brain for Every Team" → "About Cubigent" (the part before the first separator). */
const stripBrand = (t: string) => t.split(/\s+[|–—]\s+/)[0].trim();
const humanise = (path: string) =>
  path.replace(/^\/|\/$/g, '').split('/').pop()!.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) || 'Home';

export function groupByCategory(rows: Array<{ label: string; slug: string; cat?: { name: string; slug: string } | null }>, hubFor: (slug: string) => string | null): DirectoryGroup[] {
  const map = new Map<string, DirectoryGroup>();
  for (const r of rows) {
    const c = r.cat?.name ? r.cat : UNCATEGORISED;
    let g = map.get(c.slug);
    if (!g) { g = { name: c.name, slug: c.slug, hubPath: c.slug ? hubFor(c.slug) : null, items: [] }; map.set(c.slug, g); }
    g.items.push([r.label, r.slug]);
  }
  // Named categories A–Z; "General" (uncategorised) always last.
  return [...map.values()].sort((a, b) => (!a.slug ? 1 : !b.slug ? -1 : a.name.localeCompare(b.name)));
}

export async function buildSiteDirectory(now: Date = new Date()): Promise<SiteDirectory> {
  const doc = await getDoc();
  const config = doc.published;

  const titleByPath = new Map(SEO_PAGES.map((p) => [p.path, stripBrand(p.title)]));
  const pages = eligiblePagePaths(config).map((path) => ({ title: path === '/' ? 'Home' : titleByPath.get(path) || humanise(path), path }));

  const live: any = { status: 'published', $or: [{ publishedAt: { $exists: false } }, { publishedAt: null }, { publishedAt: { $lte: now } }] };
  const [posts, terms] = await Promise.all([
    BlogPost.find(live).select('title slug category publishedAt').populate('category', 'name slug').sort({ publishedAt: -1, slug: 1 }).lean(),
    GlossaryTerm.find(live).select('title slug category').populate('category', 'name slug').sort({ title: 1 }).lean(),
  ]);
  const cat = (x: any) => (x.category && x.category.name ? { name: String(x.category.name), slug: String(x.category.slug) } : null);

  const toolGroups: DirectoryGroup[] = TOOL_CATEGORIES.map((name) => ({
    name,
    slug: TOOL_HUB_SLUGS[name],
    hubPath: `${TOOLS_BASE}${TOOL_HUB_SLUGS[name]}/`,
    items: TOOL_CATALOG.filter((t) => t.category === name).map((t): DirectoryItem => [t.name, t.slug]),
  })).filter((g) => g.items.length);

  const blogGroups = groupByCategory(posts.map((p: any) => ({ label: p.title, slug: p.slug, cat: cat(p) })), (s) => `/blog?category=${encodeURIComponent(s)}`);
  const termGroups = groupByCategory(terms.map((t: any) => ({ label: t.title, slug: t.slug, cat: cat(t) })), (s) => `/glossary?category=${encodeURIComponent(s)}`);

  const count = (g: DirectoryGroup[]) => g.reduce((n, x) => n + x.items.length, 0);
  const totals = { pages: pages.length, tools: count(toolGroups), blogs: posts.length, glossary: terms.length, all: 0 };
  totals.all = totals.pages + totals.tools + totals.blogs + totals.glossary;

  return {
    origin: PUBLIC_ORIGIN(),
    generatedAt: now.toISOString(),
    totals,
    pages,
    tools: { hubPath: TOOLS_BASE, basePath: TOOLS_BASE, groups: toolGroups, total: totals.tools },
    blogs: { hubPath: '/blog', basePath: '/blog/', groups: blogGroups, total: totals.blogs },
    glossary: { hubPath: '/glossary', basePath: '/glossary/', groups: termGroups, total: totals.glossary },
  };
}

// ── short in-process cache: one build serves every visitor for TTL seconds ──
const TTL_MS = Math.max(5, Number(process.env.SITE_DIRECTORY_TTL_SECONDS) || 300) * 1000;
interface CacheEntry { at: number; body: string; etag: string; data: SiteDirectory }
let cached: CacheEntry | null = null;
let inflight: Promise<CacheEntry> | null = null;

export async function getSiteDirectoryCached(): Promise<CacheEntry> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached;
  if (!inflight) {
    inflight = (async () => {
      const data = await buildSiteDirectory();
      // The ETag ignores generatedAt so an unchanged site keeps the same validator across rebuilds.
      const stable = JSON.stringify({ ...data, generatedAt: '' });
      cached = { at: Date.now(), body: JSON.stringify(data), etag: etagOf(stable), data };
      return cached;
    })().finally(() => { inflight = null; });
  }
  try { return await inflight!; } catch (e) {
    if (cached) return cached; // serve the last good copy if the database blips
    throw e;
  }
}

export function resetSiteDirectoryCache() { cached = null; inflight = null; }
