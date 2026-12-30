/**
 * Site directory (the data behind the website's /sitemap page): tool catalogue stays in step with the SEO slug
 * list, grouping rules, and the build from (mocked) published content.
 */
import { SEO_TOOL_SLUGS } from '../../../src/config/seoInventory';
import { TOOL_CATALOG, TOOL_CATEGORIES, TOOL_HUB_SLUGS } from '../../../src/config/toolCatalog';
import { defaultConfig } from '../../../src/services/seoVisibility/config';

const chain = (rows: any[]) => ({ select: () => ({ populate: () => ({ sort: () => ({ lean: async () => rows }) }) }) });
let posts: any[] = [];
let terms: any[] = [];
jest.mock('../../../src/models/BlogPost', () => ({ __esModule: true, default: { find: () => chain(posts) } }));
jest.mock('../../../src/models/GlossaryTerm', () => ({ __esModule: true, default: { find: () => chain(terms) } }));
jest.mock('../../../src/services/seoVisibility/service', () => ({ getDoc: async () => ({ published: defaultConfig() }) }));

import { buildSiteDirectory, groupByCategory, getSiteDirectoryCached, resetSiteDirectoryCache } from '../../../src/services/siteDirectory';

describe('tool catalogue', () => {
  it('TC-SDIR-001 @smoke covers exactly the SEO tool slugs (minus the category hubs), once each', () => {
    const hubs = new Set(Object.values(TOOL_HUB_SLUGS));
    const expected = SEO_TOOL_SLUGS.filter((s) => s && !hubs.has(s)).sort();
    const actual = TOOL_CATALOG.map((t) => t.slug).sort();
    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(actual.length);
  });

  it('TC-SDIR-002 every tool has a name and a known category, and every category has tools', () => {
    for (const t of TOOL_CATALOG) {
      expect(t.name.trim().length).toBeGreaterThan(2);
      expect(TOOL_CATEGORIES).toContain(t.category);
    }
    for (const c of TOOL_CATEGORIES) expect(TOOL_CATALOG.some((t) => t.category === c)).toBe(true);
  });
});

describe('groupByCategory', () => {
  it('TC-SDIR-003 sorts named categories A–Z and puts uncategorised items last as General', () => {
    const g = groupByCategory([
      { label: 'x', slug: 'x' },
      { label: 'b1', slug: 'b1', cat: { name: 'Beta', slug: 'beta' } },
      { label: 'a1', slug: 'a1', cat: { name: 'Alpha', slug: 'alpha' } },
      { label: 'a2', slug: 'a2', cat: { name: 'Alpha', slug: 'alpha' } },
    ], (s) => `/blog?category=${s}`);
    expect(g.map((x) => x.name)).toEqual(['Alpha', 'Beta', 'General']);
    expect(g[0].items).toEqual([['a1', 'a1'], ['a2', 'a2']]);
    expect(g[0].hubPath).toBe('/blog?category=alpha');
    expect(g[2].hubPath).toBeNull();
  });
});

describe('buildSiteDirectory', () => {
  beforeEach(() => {
    resetSiteDirectoryCache();
    posts = [
      { title: 'CRM basics', slug: 'crm-basics', category: { name: 'CRM', slug: 'crm' } },
      { title: 'Orphan post', slug: 'orphan', category: null },
    ];
    terms = [
      { title: 'Lead', slug: 'lead', category: { name: 'Sales', slug: 'sales' } },
      { title: 'Churn', slug: 'churn', category: { name: 'Sales', slug: 'sales' } },
      { title: 'KPI', slug: 'kpi', category: { name: 'Business', slug: 'business' } },
    ];
  });

  it('TC-SDIR-004 @smoke returns pages, tools, blogs and glossary with consistent totals', async () => {
    const d = await buildSiteDirectory(new Date('2026-12-11T00:00:00Z'));
    expect(d.origin).toBe('https://cubigent.com');
    expect(d.totals.tools).toBe(TOOL_CATALOG.length);
    expect(d.totals.blogs).toBe(2);
    expect(d.totals.glossary).toBe(3);
    expect(d.totals.all).toBe(d.totals.pages + d.totals.tools + d.totals.blogs + d.totals.glossary);
    expect(d.tools.groups.reduce((n, g) => n + g.items.length, 0)).toBe(d.totals.tools);
    expect(d.glossary.groups.map((g) => g.name)).toEqual(['Business', 'Sales']);
    expect(d.blogs.groups.map((g) => g.name)).toEqual(['CRM', 'General']);
    expect(d.tools.groups.find((g) => g.name === 'Finance')!.hubPath).toBe('/resources/free-tools/finance/');
  });

  it('TC-SDIR-005 pages list excludes admin-excluded pages and uses clean titles', async () => {
    const d = await buildSiteDirectory();
    const paths = d.pages.map((p) => p.path);
    expect(paths).toContain('/products/crm');
    expect(paths).not.toContain('/sitemap');
    expect(d.pages.find((p) => p.path === '/about')!.title).toBe('About Cubigent');
    expect(d.pages.every((p) => !p.title.includes(' | '))).toBe(true);
    expect(d.pages.find((p) => p.path === '/')!.title).toBe('Home');
  });

  it('TC-SDIR-006 the cached copy is reused and has a stable ETag', async () => {
    const a = await getSiteDirectoryCached();
    const b = await getSiteDirectoryCached();
    expect(b).toBe(a);
    expect(a.etag).toMatch(/^"[0-9a-f]{24}"$/);
  });
});
