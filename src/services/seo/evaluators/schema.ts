import { PageType } from '../constants';
import { PageSnapshot } from '../parse';
import { Evaluator } from './types';
import { absent, fail, list, na, normalizeWords, pass, plural, warn } from './helpers';

/** Every typed node in the page's JSON-LD (flattening arrays and @graph). */
export function schemaNodes(snap: PageSnapshot): Array<{ types: string[]; node: any }> {
  const out: Array<{ types: string[]; node: any }> = [];
  const walk = (n: any, depth = 0) => {
    if (!n || typeof n !== 'object' || depth > 8) return;
    if (Array.isArray(n)) { n.forEach((x) => walk(x, depth + 1)); return; }
    const t = n['@type'];
    const types = typeof t === 'string' ? [t] : Array.isArray(t) ? t.filter((x: unknown) => typeof x === 'string') : [];
    if (types.length) out.push({ types, node: n });
    if (n['@graph']) walk(n['@graph'], depth + 1);
    for (const v of Object.values(n)) if (v && typeof v === 'object' && !('@graph' in (n as any) && v === n['@graph'])) walk(v, depth + 1);
  };
  snap.jsonLd.forEach((b) => b.parsed && walk(b.parsed));
  return out;
}

const WEBPAGE = ['WebPage', 'AboutPage', 'ContactPage', 'CollectionPage', 'FAQPage', 'ProfilePage'];
const EXPECTED: Record<PageType, string[] | null> = {
  homepage: ['Organization', 'WebSite', 'Corporation', ...WEBPAGE],
  blog: ['Article', 'BlogPosting', 'NewsArticle', 'TechArticle'],
  glossary: ['DefinedTerm', 'DefinedTermSet', 'Article', ...WEBPAGE],
  product: ['Product', 'SoftwareApplication', 'Offer', 'Service', ...WEBPAGE],
  service: ['Service', 'Product', ...WEBPAGE],
  pricing: ['Product', 'Offer', 'SoftwareApplication', ...WEBPAGE],
  faq: ['FAQPage'],
  contact: ['ContactPage', 'Organization', 'LocalBusiness', ...WEBPAGE],
  company: ['AboutPage', 'Organization', 'Corporation', ...WEBPAGE],
  industry: ['Service', 'Article', 'Product', 'SoftwareApplication', ...WEBPAGE],
  feature: ['Service', 'Article', 'Product', 'SoftwareApplication', ...WEBPAGE],
  campaign: ['Service', 'Product', 'Event', 'Article', ...WEBPAGE],
  resource: ['Article', 'VideoObject', 'CollectionPage', ...WEBPAGE],
  category: ['CollectionPage', 'Blog', 'ItemList', ...WEBPAGE],
  legal: ['WebPage'],
  custom: null,
};

// What each type needs at minimum (the properties search-engine documentation lists as required).
const REQUIRED: Record<string, string[]> = {
  Article: ['headline', 'author', 'datePublished'], BlogPosting: ['headline', 'author', 'datePublished'],
  NewsArticle: ['headline', 'author', 'datePublished'], TechArticle: ['headline', 'author', 'datePublished'],
  Organization: ['name', 'url'], Corporation: ['name', 'url'], LocalBusiness: ['name', 'address'],
  Product: ['name'], Service: ['name'], SoftwareApplication: ['name'], FAQPage: ['mainEntity'],
  BreadcrumbList: ['itemListElement'], WebSite: ['url'], DefinedTerm: ['name'], VideoObject: ['name', 'thumbnailUrl', 'uploadDate'],
  Event: ['name', 'startDate'],
};

const filled = (v: unknown): boolean => {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  return true;
};

const hasType = (n: { types: string[] }, ...t: string[]) => n.types.some((x) => t.includes(x));
const textOf = (v: any): string => (typeof v === 'string' ? v : v && typeof v === 'object' ? String(v.name || v['@id'] || '') : '');

export const schemaEvaluators: Record<string, Evaluator> = {
  'schema.detected': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      if (ctx.page.pageType === 'legal' || ctx.page.pageType === 'custom') {
        return s.jsonLd.length ? pass(plural(s.jsonLd.length, 'JSON-LD block'), 'The page has structured data.') : na('Structured data is optional for this page type.');
      }
      if (s.jsonLd.length) return pass(plural(s.jsonLd.length, 'JSON-LD block'), `Structured data found: ${list([...new Set(s.jsonLd.flatMap((j) => j.types))]) || 'blocks without a type'}.`);
      return ctx.jsDependent
        ? absent(ctx, 'none', 'No structured data was found')
        : warn('none', 'No JSON-LD structured data was found. It is optional, but it helps search engines understand this page.');
    },
  },

  'schema.json_valid': {
    needs: 'snap',
    run: (ctx) => {
      const blocks = ctx.snap!.jsonLd;
      if (!blocks.length) return na('The page has no JSON-LD.');
      const bad = blocks.filter((b) => b.error);
      if (!bad.length) return pass(plural(blocks.length, 'block'), 'Every JSON-LD block is valid JSON.');
      return fail(`${bad.length} of ${blocks.length} invalid`, `JSON-LD that does not parse: ${list(bad.map((b) => b.error!), 2)}.`, { evidence: { errors: bad.map((b) => ({ error: b.error, snippet: b.raw.slice(0, 200) })) } });
    },
  },

  'schema.type_matches': {
    needs: 'snap',
    run: (ctx) => {
      const nodes = schemaNodes(ctx.snap!);
      if (!nodes.length) return na('The page has no structured data to compare with its purpose.');
      const expected = EXPECTED[ctx.page.pageType];
      const found = [...new Set(nodes.flatMap((n) => n.types))];
      if (!expected) return pass(list(found), 'No particular type is expected for a custom page.');
      if (found.some((t) => expected.includes(t))) return pass(list(found), `The structured data includes a type that fits a ${ctx.page.pageType} page.`);
      return warn(list(found), `The declared types (${list(found)}) do not match what is usual for a ${ctx.page.pageType} page (${list(expected.slice(0, 4))}…).`, { evidence: { found, expected } });
    },
  },

  'schema.required_props': {
    needs: 'snap',
    run: (ctx) => {
      const nodes = schemaNodes(ctx.snap!);
      const problems: string[] = [];
      let checked = 0;
      for (const n of nodes) {
        for (const t of n.types) {
          const req = REQUIRED[t];
          if (!req) continue;
          checked++;
          const missing = req.filter((p) => !filled(n.node[p]));
          if (missing.length) problems.push(`${t}: ${list(missing)}`);
        }
      }
      if (!checked) return na('No structured data with a known set of required properties was found.');
      if (problems.length) return fail(plural(problems.length, 'type') + ' incomplete', `Missing required properties — ${list(problems, 4)}.`, { evidence: { problems }, limitation: 'Checks the properties search engines list as required; it does not imply rich-result eligibility.' });
      return pass(plural(checked, 'type') + ' complete', 'Every typed block has its required properties.', { limitation: 'Does not imply rich-result eligibility.' });
    },
  },

  'schema.values_match': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const s = ctx.snap!;
      const article = schemaNodes(s).find((n) => hasType(n, 'Article', 'BlogPosting', 'NewsArticle', 'TechArticle'));
      if (!article) return na('No article markup to compare with the visible page.');
      const headline = textOf(article.node.headline);
      if (!headline) return na('The article markup has no headline to compare.');
      const visible = [s.h1s[0] || '', s.title].filter(Boolean);
      const hw = new Set(normalizeWords(headline));
      const best = Math.max(0, ...visible.map((v) => { const vw = normalizeWords(v); const inter = vw.filter((w) => hw.has(w)).length; return inter / Math.max(1, Math.min(hw.size, vw.length)); }));
      if (best >= 0.6) return pass(`“${headline}”`, 'The schema headline matches the visible title.');
      return warn(`“${headline}”`, `The schema headline does not match the visible title (“${visible[0] || ''}”).`, { evidence: { headline, visible } });
    },
  },

  'schema.breadcrumb': {
    needs: 'snap',
    run: (ctx) => {
      const crumbs = schemaNodes(ctx.snap!).filter((n) => hasType(n, 'BreadcrumbList'));
      if (!crumbs.length) return na('The page has no BreadcrumbList markup.');
      const problems: string[] = [];
      for (const c of crumbs) {
        const items = Array.isArray(c.node.itemListElement) ? c.node.itemListElement : [];
        if (!items.length) { problems.push('empty itemListElement'); continue; }
        items.forEach((it: any, i: number) => {
          if (it?.position === undefined) problems.push(`item ${i + 1} has no position`);
          if (!filled(it?.name) && !filled(it?.item?.name)) problems.push(`item ${i + 1} has no name`);
          if (i < items.length - 1 && !filled(it?.item)) problems.push(`item ${i + 1} has no item URL`);
        });
      }
      if (problems.length) return fail(plural(problems.length, 'problem'), `Breadcrumb markup problems: ${list(problems, 3)}.`, { evidence: { problems } });
      return pass('valid', 'The BreadcrumbList is complete.');
    },
  },

  'schema.organization': {
    needs: 'snap',
    run: (ctx) => {
      const org = schemaNodes(ctx.snap!).find((n) => hasType(n, 'Organization', 'Corporation', 'LocalBusiness'));
      if (!org) return ctx.jsDependent ? absent(ctx, 'none', 'No Organization markup was found') : warn('none', 'No Organization markup was found; add it so search engines can identify the company.');
      const missing = ['name', 'url'].filter((p) => !filled(org.node[p]));
      if (missing.length) return fail('incomplete', `The Organization markup is missing: ${list(missing)}.`);
      return pass(textOf(org.node.name) || 'present', 'The Organization markup has a name and URL.', { evidence: { hasLogo: filled(org.node.logo) } });
    },
  },

  'schema.appropriate': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      const nodes = schemaNodes(s);
      if (!nodes.length) return na('The page has no structured data.');
      const issues: string[] = [];
      const visibleFaq = s.headings.some((h) => /\bfaq|frequently asked|common questions\b/i.test(h.text));
      if (nodes.some((n) => hasType(n, 'FAQPage')) && !visibleFaq) issues.push('FAQPage markup without a visible FAQ on the page');
      if (nodes.some((n) => hasType(n, 'Product', 'Offer')) && ['blog', 'legal', 'glossary'].includes(ctx.page.pageType)) issues.push(`Product markup on a ${ctx.page.pageType} page`);
      if (nodes.some((n) => hasType(n, 'Review', 'AggregateRating'))) issues.push('review/rating markup — make sure the reviews are visible to visitors and genuine');
      if (nodes.some((n) => hasType(n, 'Article', 'BlogPosting', 'NewsArticle')) && ['homepage', 'pricing', 'contact', 'legal'].includes(ctx.page.pageType)) issues.push(`Article markup on a ${ctx.page.pageType} page`);
      const limitation = 'This checks markup against the page; it does not guarantee, or imply, rich-result eligibility.';
      if (issues.length) return warn(plural(issues.length, 'concern'), `Markup that may not match the page: ${list(issues, 3)}.`, { evidence: { issues }, limitation });
      return pass('consistent', 'The structured data matches the page content.', { limitation });
    },
  },
};
