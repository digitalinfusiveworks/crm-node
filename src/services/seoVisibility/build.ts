import crypto from 'crypto';
import type { SeoVisibilityConfigShape } from '../../models/SeoVisibility';
import { SEO_PAGES, SEO_TOOL_SLUGS } from '../../config/seoInventory';
import { TOOL_CATALOG, TOOL_CATEGORIES, TOOL_HUB_SLUGS } from '../../config/toolCatalog';

export interface BuiltFile {
  name: string;
  contentType: string;
  body: string;
  urlCount: number;
  lastModified: Date;
}

export interface ContentItem { slug: string; lastmod?: Date | null; title?: string; excerpt?: string; cat?: { name: string; slug: string } | null }
export interface BuildInput {
  origin: string;
  config: SeoVisibilityConfigShape;
  blogs: ContentItem[];
  terms: ContentItem[];
  now?: Date;
  shardSize?: number;
  /**
   * 'categories' (default): sitemap.xml is an index of one child sitemap per category (sitemap-blog-<category>.xml,
   * sitemap-tools-finance.xml …). 'combined': one sitemap.xml with every URL (env SEO_SITEMAP_LAYOUT=combined).
   */
  layout?: 'categories' | 'combined';
}

export const XML_CT = 'application/xml; charset=utf-8';
export const TEXT_CT = 'text/plain; charset=utf-8';
/**
 * Bump when the shape of the generated files changes: the worker then rebuilds once after deploy instead of
 * waiting for the next content change / daily reconcile.
 */
export const GENERATOR_VERSION = 4;
/** Same-origin CSS so a human opening sitemap.xml sees a tidy page (XSLT is being removed from browsers; CSS is not). */
export const SITEMAP_STYLESHEET = '<?xml-stylesheet type="text/css" href="/sitemap.css"?>\n';
export const DEFAULT_SHARD = 10000; // sitemap protocol allows 50,000 per file; smaller keeps each file fast

export const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export const etagOf = (body: string): string => `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 24)}"`;

const iso = (d?: Date | null): string | undefined => (d && !isNaN(d.getTime()) ? d.toISOString() : undefined);

interface UrlEntry { loc: string; lastmod?: Date | null }

function urlset(entries: UrlEntry[], styled = false): string {
  const rows = entries.map((e) => {
    const lm = iso(e.lastmod);
    return `  <url><loc>${xmlEscape(e.loc)}</loc>${lm ? `<lastmod>${lm}</lastmod>` : ''}</url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n${styled ? SITEMAP_STYLESHEET : ''}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}\n</urlset>\n`;
}

function sitemapIndex(children: Array<{ loc: string; lastmod?: Date | null }>): string {
  const rows = children.map((c) => {
    const lm = iso(c.lastmod);
    return `  <sitemap><loc>${xmlEscape(c.loc)}</loc>${lm ? `<lastmod>${lm}</lastmod>` : ''}</sitemap>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n${SITEMAP_STYLESHEET}<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}\n</sitemapindex>\n`;
}

const maxDate = (ds: Array<Date | null | undefined>): Date | undefined => {
  const valid = ds.filter((d): d is Date => !!d && !isNaN(d.getTime()));
  return valid.length ? new Date(Math.max(...valid.map((d) => d.getTime()))) : undefined;
};

/** Eligible static page paths (inventory + admin extras − admin exclusions). */
export function eligiblePagePaths(config: SeoVisibilityConfigShape): string[] {
  const excluded = new Set(Object.keys(config.sitemap.excludePaths));
  const all = [...SEO_PAGES.map((p) => p.path), ...config.sitemap.extraPaths];
  return [...new Set(all)].filter((p) => !excluded.has(p)).sort();
}

export function toolPaths(): string[] {
  const base = '/resources/free-tools/';
  return SEO_TOOL_SLUGS.map((s) => (s ? `${base}${s}/` : base));
}

function chunk<T>(arr: T[], size: number): T[][] {
  if (arr.length <= size) return [arr];
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function addGroup(files: BuiltFile[], base: string, entries: UrlEntry[], size: number): string[] {
  if (!entries.length) return [];
  const names: string[] = [];
  const parts = chunk(entries, size);
  parts.forEach((part, i) => {
    const name = parts.length === 1 ? `${base}.xml` : `${base}-${i + 1}.xml`;
    files.push({ name, contentType: XML_CT, body: urlset(part, true), urlCount: part.length, lastModified: maxDate(part.map((p) => p.lastmod)) || new Date(0) });
    names.push(name);
  });
  return names;
}

const slugOf = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'general';

/** First path segment decides the group of a static page ("/products/crm" → products); root-level pages → company. */
function pageGroup(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts.length > 1 ? slugOf(parts[0]) : 'company';
}

/**
 * Builds the sitemaps.
 *  - layout 'categories' (default): sitemap.xml is an index; every category has its own child sitemap with full URLs:
 *      sitemap-pages-<group>.xml, sitemap-tools-<category>.xml, sitemap-blog-<category>.xml, sitemap-glossary-<category>.xml
 *    (a category over `shardSize` URLs continues in …-1.xml, …-2.xml).
 *  - layout 'combined': a single sitemap.xml holding every URL.
 * Empty groups produce no file (never an empty urlset).
 */
export function buildSitemaps(input: BuildInput): BuiltFile[] {
  const { origin, config } = input;
  const size = input.shardSize ?? DEFAULT_SHARD;
  const abs = (p: string) => `${origin}${p}`;
  const layout = input.layout ?? (process.env.SEO_SITEMAP_LAYOUT === 'combined' ? 'combined' : 'categories');

  const pagePaths = eligiblePagePaths(config);
  const toolSlugToCat = new Map(TOOL_CATALOG.map((t) => [t.slug, slugOf(t.category)]));
  for (const c of TOOL_CATEGORIES) toolSlugToCat.set(TOOL_HUB_SLUGS[c], slugOf(c)); // the category hub page lives with its category

  const buckets = new Map<string, GEntry[]>(); // child base name → entries (insertion order = index order)
  const push = (base: string, e: GEntry) => { const l = buckets.get(base); if (l) l.push(e); else buckets.set(base, [e]); };

  type GEntry = UrlEntry & { g: string };
  const pageEntries: GEntry[] = pagePaths.map((p) => ({ loc: abs(p), g: pageGroup(p) }));
  const toolEntries: GEntry[] = toolPaths().map((p) => { const slug = p.replace('/resources/free-tools/', '').replace(/\/$/, ''); return { loc: abs(p), g: toolSlugToCat.get(slug) || 'general' }; });
  const blogEntries: GEntry[] = input.blogs.map((b) => ({ loc: abs(`/blog/${encodeURIComponent(b.slug)}`), lastmod: b.lastmod, g: b.cat?.slug ? slugOf(b.cat.slug) : 'general' }));
  const termEntries: GEntry[] = input.terms.map((t) => ({ loc: abs(`/glossary/${encodeURIComponent(t.slug)}`), lastmod: t.lastmod, g: t.cat?.slug ? slugOf(t.cat.slug) : 'general' }));

  if (layout === 'combined') {
    const all: UrlEntry[] = [...pageEntries, ...toolEntries, ...blogEntries, ...termEntries].map(({ loc, lastmod }) => ({ loc, lastmod }));
    if (!all.length) return [];
    return [{ name: 'sitemap.xml', contentType: XML_CT, body: urlset(all, true), urlCount: all.length, lastModified: maxDate(all.map((e) => e.lastmod)) || new Date(0) }];
  }

  const groupOrder = (list: Array<{ g: string }>, prefix: string, first?: string[]) => {
    const names = [...new Set(list.map((x) => x.g))];
    // Home/company first for pages, "general" always last, everything else A–Z
    return names.sort((a, b) => (a === 'general' ? 1 : b === 'general' ? -1 : first?.includes(a) ? -1 : first?.includes(b) ? 1 : a.localeCompare(b))).map((g) => `${prefix}-${g}`);
  };
  for (const e of pageEntries) push(`sitemap-pages-${e.g}`, e);
  for (const e of toolEntries) push(`sitemap-tools-${e.g}`, e);
  for (const e of blogEntries) push(`sitemap-blog-${e.g}`, e);
  for (const e of termEntries) push(`sitemap-glossary-${e.g}`, e);

  const order = [
    ...groupOrder(pageEntries, 'sitemap-pages', ['company']),
    ...groupOrder(toolEntries, 'sitemap-tools'),
    ...groupOrder(blogEntries, 'sitemap-blog'),
    ...groupOrder(termEntries, 'sitemap-glossary'),
  ];
  const files: BuiltFile[] = [];
  const childNames: string[] = [];
  for (const base of order) childNames.push(...addGroup(files, base, buckets.get(base)!, size));
  if (!files.length) return [];

  const children = childNames.map((n) => { const lm = files.find((f) => f.name === n)!.lastModified; return { loc: abs(`/${n}`), lastmod: lm.getTime() ? lm : undefined }; });
  files.unshift({
    name: 'sitemap.xml', contentType: XML_CT, body: sitemapIndex(children), urlCount: childNames.length,
    lastModified: maxDate(children.map((c) => c.lastmod)) || new Date(0),
  });
  return files;
}

/** robots.txt — shared exclusions are repeated inside every dedicated group (a crawler obeys only its own group). */
export function buildRobots(config: SeoVisibilityConfigShape, origin: string): BuiltFile {
  const disallow = config.robots.sharedDisallow.map((p) => `Disallow: ${p}`);
  const lines: string[] = ['User-agent: *', 'Allow: /', ...disallow, ''];
  for (const [agent, policy] of Object.entries(config.robots.agents)) {
    if (policy === 'default') continue;
    lines.push(`User-agent: ${agent}`);
    if (policy === 'block') lines.push('Disallow: /');
    else lines.push('Allow: /', ...disallow);
    lines.push('');
  }
  lines.push(`Sitemap: ${origin}/sitemap.xml`, '');
  return { name: 'robots.txt', contentType: TEXT_CT, body: lines.join('\n'), urlCount: 0, lastModified: new Date(0) };
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

export interface LlmsResult { file: BuiltFile; full?: BuiltFile; linkCount: number }

/** llms.txt: a short curated map (not a dump of every URL), plus optional llms-full.txt with page summaries. */
export function buildLlms(input: BuildInput): LlmsResult | null {
  const { config, origin } = input;
  if (!config.llms.enabled) return null;
  const pageMap = new Map(SEO_PAGES.map((p) => [p.path, p]));
  const eligible = new Set(eligiblePagePaths(config));
  const link = (path: string, title: string, desc?: string) => `- [${clean(title)}](${origin}${path})${desc ? `: ${clean(desc)}` : ''}`;
  const seen = new Set<string>();
  const out: string[] = [`# Cubigent`, '', `> ${config.llms.summary}`, ''];
  const full: string[] = [...out];
  let count = 0;
  const room = () => count < config.llms.maxLinks;

  const take = (path: string, title: string, desc: string | undefined, into: string[]) => {
    if (seen.has(path) || !room()) return;
    seen.add(path); count++;
    into.push(link(path, title, desc));
  };

  for (const sec of config.llms.sections) {
    const items: string[] = [];
    const paths = [
      ...(sec.paths || []),
      ...(sec.prefix ? [...eligible].filter((p) => p.startsWith(sec.prefix!)).sort() : []),
    ];
    for (const p of paths) {
      if (!eligible.has(p)) continue; // never advertise a page the sitemap excludes
      const page = pageMap.get(p);
      take(p, page?.title || p, page?.description, items);
    }
    if (items.length) { out.push(`## ${sec.title}`, ...items, ''); }
  }

  const res: string[] = [];
  for (const h of config.llms.resourceHubs) take(h.path, h.label, h.description, res);
  const toolSet = new Set(toolPaths());
  for (const t of config.llms.featuredTools) {
    const p = `/resources/free-tools/${t.slug}/`;
    if (toolSet.has(p)) take(p, t.label, t.description, res);
  }
  if (res.length) out.push('## Resources', ...res, '');

  out.push('## Optional', `- [Sitemap](${origin}/sitemap.xml): Complete eligible URL inventory.`, '');
  const body = out.join('\n');

  let fullFile: BuiltFile | undefined;
  if (config.llms.includeFull) {
    const f: string[] = [`# Cubigent`, '', `> ${config.llms.summary}`, ''];
    const addList = (title: string, items: ContentItem[], prefix: string) => {
      if (!items.length) return;
      f.push(`## ${title}`);
      for (const it of items.slice(0, 500)) f.push(link(`${prefix}${encodeURIComponent(it.slug)}`, it.title || it.slug, it.excerpt));
      f.push('');
    };
    f.push(...out.slice(4).filter((l) => !l.startsWith('## Optional') && !l.startsWith('- [Sitemap]')));
    addList('Blog posts', input.blogs, '/blog/');
    addList('Glossary', input.terms, '/glossary/');
    f.push(`Sitemap: ${origin}/sitemap.xml`, '');
    fullFile = { name: 'llms-full.txt', contentType: TEXT_CT, body: f.join('\n'), urlCount: 0, lastModified: new Date(0) };
  }

  return { file: { name: 'llms.txt', contentType: TEXT_CT, body, urlCount: count, lastModified: new Date(0) }, full: fullFile, linkCount: count };
}

/** Safety checks. Any failure means: do NOT publish this set — keep serving the last known good one. */
export function validateSet(files: BuiltFile[], origin: string, config: SeoVisibilityConfigShape): string[] {
  const errors: string[] = [];
  const names = new Set(files.map((f) => f.name));
  for (const req of ['sitemap.xml', 'robots.txt']) if (!names.has(req)) errors.push(`${req} missing`);
  const allLocs = new Set<string>();
  for (const f of files) {
    if (f.name.endsWith('.xml') && f.body.includes('<urlset')) { // a combined sitemap.xml or a child file; indexes only list files
      if (f.urlCount > 50000) errors.push(`${f.name} exceeds 50,000 URLs`);
      if (Buffer.byteLength(f.body, 'utf8') > 45 * 1024 * 1024) errors.push(`${f.name} is close to the 50 MB sitemap limit`);
      for (const m of f.body.matchAll(/<loc>([^<]+)<\/loc>/g)) {
        const loc = m[1].replace(/&amp;/g, '&');
        if (!loc.startsWith(origin + '/')) errors.push(`${f.name}: URL outside ${origin}: ${loc}`);
        if (allLocs.has(loc)) errors.push(`Duplicate URL in sitemaps: ${loc}`);
        allLocs.add(loc);
      }
    }
    if (f.name === 'robots.txt') {
      const star = /User-agent: \*\n([\s\S]*?)(?:\n\n|$)/.exec(f.body);
      if (star && /^Disallow: \/\s*$/m.test(star[1])) errors.push('robots.txt would block all crawlers');
      if (/noindex/i.test(f.body)) errors.push('robots.txt must not contain Noindex lines');
    }
    if (f.name === 'llms.txt' && f.urlCount > config.llms.maxLinks) errors.push('llms.txt has too many links');
  }
  const index = files.find((f) => f.name === 'sitemap.xml' && f.body.includes('<sitemapindex'));
  if (index) for (const m of index.body.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const child = m[1].slice(origin.length + 1);
    if (!names.has(child)) errors.push(`Index points to missing file ${child}`);
  }
  if (allLocs.size === 0) errors.push('Sitemap would be empty');
  return errors;
}
