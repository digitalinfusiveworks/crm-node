/**
 * services/seoVisibility — pure generators: sitemap index + one child per category (or one combined file), escaping, lastmod only when real,
 * robots.txt groups, llms.txt curation, safety validation, and config normalisation.
 */
import { buildSitemaps, buildRobots, buildLlms, validateSet, eligiblePagePaths, xmlEscape } from '../../../src/services/seoVisibility/build';
import { defaultConfig, normalizeConfig, diffConfig, ConfigError } from '../../../src/services/seoVisibility/config';

const ORIGIN = 'https://cubigent.com';
const input = (over: any = {}) => ({ origin: ORIGIN, config: defaultConfig(), blogs: [], terms: [], ...over });

describe('sitemap builder', () => {
  const cat = (name: string) => ({ name, slug: name.toLowerCase().replace(/\s+/g, '-') });
  const content = () => input({
    blogs: [
      { slug: 'a-post', lastmod: new Date('2026-11-01T00:00:00Z'), cat: cat('SEO Tips') },
      { slug: 'b-post', lastmod: new Date('2026-11-05T00:00:00Z'), cat: cat('SEO Tips') },
      { slug: 'c-post', cat: cat('Sales') },
      { slug: 'loose-post' },
    ],
    terms: [{ slug: 'crm', cat: cat('Sales') }, { slug: 'kpi' }],
  });
  const get = (files: ReturnType<typeof buildSitemaps>, n: string) => files.find((f) => f.name === n)!;

  it('TC-SEOV-U01 @smoke sitemap.xml is an index with one full-URL child sitemap per category', () => {
    const files = buildSitemaps(content());
    const idx = get(files, 'sitemap.xml').body;
    expect(idx).toContain('<sitemapindex');
    expect(idx).toContain('<?xml-stylesheet type="text/css" href="/sitemap.css"?>');
    for (const n of ['sitemap-pages-company.xml', 'sitemap-pages-products.xml', 'sitemap-tools-finance.xml', 'sitemap-tools-hr.xml', 'sitemap-blog-seo-tips.xml', 'sitemap-blog-sales.xml', 'sitemap-blog-general.xml', 'sitemap-glossary-sales.xml', 'sitemap-glossary-general.xml']) {
      expect(idx).toContain(`<loc>https://cubigent.com/${n}</loc>`);
      expect(files.map((f) => f.name)).toContain(n);
    }
    expect(get(files, 'sitemap.xml').urlCount).toBe(files.length - 1);
    // order: pages, tools, blog, glossary; "general" last inside each
    expect(idx.indexOf('sitemap-pages-')).toBeLessThan(idx.indexOf('sitemap-tools-'));
    expect(idx.indexOf('sitemap-tools-')).toBeLessThan(idx.indexOf('sitemap-blog-'));
    expect(idx.indexOf('sitemap-blog-sales')).toBeLessThan(idx.indexOf('sitemap-blog-general'));
    expect(idx.indexOf('sitemap-blog-')).toBeLessThan(idx.indexOf('sitemap-glossary-'));
  });

  it('TC-SEOV-U02 each child holds real URLs for its category only; lastmod only when a real date exists', () => {
    const files = buildSitemaps(content());
    const seo = get(files, 'sitemap-blog-seo-tips.xml');
    expect(seo.urlCount).toBe(2);
    expect(seo.body).toContain('<loc>https://cubigent.com/blog/a-post</loc><lastmod>2026-11-01T00:00:00.000Z</lastmod>');
    expect(seo.body).not.toContain('c-post');
    expect(get(files, 'sitemap-blog-sales.xml').body).not.toContain('<lastmod>');
    expect(get(files, 'sitemap-glossary-sales.xml').body).toContain('<loc>https://cubigent.com/glossary/crm</loc>');
    expect(get(files, 'sitemap-glossary-general.xml').body).toContain('/glossary/kpi</loc>');
    // tools: category hub page lives with its category
    const fin = get(files, 'sitemap-tools-finance.xml').body;
    expect(fin).toContain('https://cubigent.com/resources/free-tools/gst-calculator/</loc>');
    expect(fin).toContain('https://cubigent.com/resources/free-tools/finance/</loc>');
    expect(get(files, 'sitemap-tools-general.xml').body).toContain('<loc>https://cubigent.com/resources/free-tools/</loc>');
    // pages
    expect(get(files, 'sitemap-pages-company.xml').body).toContain('<loc>https://cubigent.com/about</loc>');
    expect(get(files, 'sitemap-pages-products.xml').body).toContain('/products/crm</loc>');
    const everything = files.filter((f) => f.name !== 'sitemap.xml').map((f) => f.body).join('');
    expect(everything).not.toContain('/legal/privacy-policy');
    expect(everything).not.toMatch(/<(priority|changefreq)>/);
  });

  it('TC-SEOV-U03 a category above the shard size continues in numbered files', () => {
    const blogs = Array.from({ length: 5 }, (_, i) => ({ slug: `p${i}`, cat: cat('Big') }));
    const files = buildSitemaps(input({ blogs, shardSize: 2 }));
    const names = files.map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(['sitemap-blog-big-1.xml', 'sitemap-blog-big-2.xml', 'sitemap-blog-big-3.xml']));
    expect(names).not.toContain('sitemap-blog-big.xml');
    expect(get(files, 'sitemap.xml').body).toContain('https://cubigent.com/sitemap-blog-big-3.xml');
    expect(get(files, 'sitemap-blog-big-3.xml').urlCount).toBe(1);
  });

  it('TC-SEOV-U03b layout "combined" gives one sitemap.xml with everything', () => {
    const files = buildSitemaps({ ...content(), layout: 'combined' });
    expect(files.map((f) => f.name)).toEqual(['sitemap.xml']);
    expect(files[0].body).toContain('<urlset');
    expect(files[0].body).toContain('/blog/a-post</loc>');
    expect(files[0].body).toContain('/glossary/crm</loc>');
    expect(files[0].urlCount).toBe((files[0].body.match(/<loc>/g) || []).length);
  });

  it('TC-SEOV-U04 escapes XML and URL-encodes slugs', () => {
    expect(xmlEscape(`a&b<c>"d"'e'`)).toBe('a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;');
    const files = buildSitemaps(input({ blogs: [{ slug: 'a b&c' }] }));
    expect(get(files, 'sitemap-blog-general.xml').body).toContain('/blog/a%20b%26c</loc>');
  });

  it('TC-SEOV-U05 extra paths are added and excluded paths removed', () => {
    const cfg = defaultConfig();
    cfg.sitemap.extraPaths = ['/new-landing'];
    cfg.sitemap.excludePaths['/about'] = 'hidden for now';
    const paths = eligiblePagePaths(cfg);
    expect(paths).toContain('/new-landing');
    expect(paths).not.toContain('/about');
  });
});

describe('robots.txt builder', () => {
  it('TC-SEOV-U06 default policy emits a single * group and a Sitemap line', () => {
    const r = buildRobots(defaultConfig(), ORIGIN).body;
    expect((r.match(/User-agent:/g) || []).length).toBe(1);
    expect(r).toContain('Disallow: /dashboard');
    expect(r.trim().endsWith(`Sitemap: ${ORIGIN}/sitemap.xml`)).toBe(true);
    expect(r).not.toMatch(/^Disallow: \/$/m);
  });

  it('TC-SEOV-U07 allow groups repeat the shared exclusions; block groups disallow everything', () => {
    const cfg = defaultConfig();
    cfg.robots.agents.OAISearchBot = 'allow'; // unknown names are ignored by normalizeConfig, but the builder is name-agnostic
    cfg.robots.agents['OAI-SearchBot'] = 'allow';
    cfg.robots.agents.GPTBot = 'block';
    const r = buildRobots(cfg, ORIGIN).body;
    const oai = /User-agent: OAI-SearchBot\n([\s\S]*?)\n\n/.exec(r)![1];
    expect(oai).toContain('Allow: /');
    expect(oai).toContain('Disallow: /dashboard');
    expect(/User-agent: GPTBot\nDisallow: \/\n/.test(r)).toBe(true);
  });
});

describe('llms.txt builder', () => {
  it('TC-SEOV-U08 curated: respects maxLinks, never links excluded pages, uses the summary, adds hubs and featured tools', () => {
    const cfg = defaultConfig();
    cfg.sitemap.excludePaths['/about'] = 'x';
    const res = buildLlms(input({ config: cfg }))!;
    expect(res.file.body.startsWith('# Cubigent\n\n> ')).toBe(true);
    expect(res.file.body).not.toContain('cubigent.com/about)');
    expect(res.file.body).toContain('(https://cubigent.com/resources/free-tools/invoice-generator/)');
    expect(res.linkCount).toBeLessThanOrEqual(cfg.llms.maxLinks);
    cfg.llms.maxLinks = 5;
    expect(buildLlms(input({ config: cfg }))!.linkCount).toBe(5);
  });

  it('TC-SEOV-U09 disabled → no file; includeFull adds blog and glossary entries', () => {
    const cfg = defaultConfig();
    cfg.llms.enabled = false;
    expect(buildLlms(input({ config: cfg }))).toBeNull();
    cfg.llms.enabled = true; cfg.llms.includeFull = true;
    const res = buildLlms(input({ config: cfg, blogs: [{ slug: 'x', title: 'X post', excerpt: 'About x' }], terms: [{ slug: 'crm', title: 'CRM' }] }))!;
    expect(res.full!.body).toContain('[X post](https://cubigent.com/blog/x): About x');
    expect(res.full!.body).toContain('(https://cubigent.com/glossary/crm)');
  });
});

describe('validation and config', () => {
  it('TC-SEOV-U10 validateSet flags blocked-everything robots, foreign hosts, duplicates and broken index links', () => {
    const cfg = defaultConfig();
    const good = [...buildSitemaps(input()), buildRobots(cfg, ORIGIN)];
    expect(validateSet(good, ORIGIN, cfg)).toEqual([]);
    const blocked = good.map((f) => (f.name === 'robots.txt' ? { ...f, body: 'User-agent: *\nDisallow: /\n' } : f));
    expect(validateSet(blocked, ORIGIN, cfg).join()).toMatch(/block all/);
    const foreign = good.map((f) => (f.name === 'sitemap-pages-company.xml' ? { ...f, body: f.body.replace('https://cubigent.com/about', 'https://evil.example/about') } : f));
    expect(validateSet(foreign, ORIGIN, cfg).join()).toMatch(/outside/);
    const dup = good.map((f) => (f.name === 'sitemap-pages-company.xml' ? { ...f, body: f.body.replace('</urlset>', '<url><loc>https://cubigent.com/about</loc></url></urlset>') } : f));
    expect(validateSet(dup, ORIGIN, cfg).join()).toMatch(/Duplicate/);
    // sharded mode: an index that points at a missing child is rejected
    const sharded = [...buildSitemaps(input()), buildRobots(cfg, ORIGIN)];
    expect(validateSet(sharded, ORIGIN, cfg)).toEqual([]);
    const child = sharded.find((f) => /^sitemap-tools/.test(f.name))!.name;
    expect(validateSet(sharded.filter((f) => f.name !== child), ORIGIN, cfg).join()).toMatch(/missing file/);
  });

  it('TC-SEOV-U11 normalizeConfig rejects Disallow /, unknown crawlers, bad policies, bad paths and placeholder summaries', () => {
    const bad = (x: any) => { try { normalizeConfig(x); return ''; } catch (e) { return (e as ConfigError).problems.join('|'); } };
    expect(bad({ robots: { sharedDisallow: ['/'] } })).toMatch(/whole site/);
    expect(bad({ robots: { agents: { EvilBot: 'block' } } })).toMatch(/Unknown crawler/);
    expect(bad({ robots: { agents: { GPTBot: 'maybe' } } })).toMatch(/Invalid policy/);
    expect(bad({ robots: { sharedDisallow: ['no-slash'] } })).toMatch(/Invalid robots path/);
    expect(bad({ llms: { summary: 'Lorem ipsum dolor' } })).toMatch(/placeholder/);
    expect(bad({ llms: { maxLinks: 500 } })).toMatch(/maxLinks/);
    expect(bad(null)).toMatch(/object/);
  });

  it('TC-SEOV-U12 normalizeConfig merges onto the base, and diffConfig reports exact before/after', () => {
    const base = defaultConfig();
    const next = normalizeConfig({ robots: { agents: { GPTBot: 'block' } }, sitemap: { extraPaths: ['/x'] } }, base);
    expect(next.robots.agents.GPTBot).toBe('block');
    expect(next.robots.agents.Googlebot).toBe('default');
    expect(diffConfig(base, next)).toEqual([
      { path: 'robots.agents.GPTBot', before: 'default', after: 'block' },
      { path: 'sitemap.extraPaths', before: [], after: ['/x'] },
    ]);
  });
});
