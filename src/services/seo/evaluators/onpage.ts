import { fleschReadingEase } from '../parse';
import { CONVERSION_TYPES } from '../pageTypes';
import { Evaluator, EvalContext } from './types';
import { absent, capList, cfg, fail, kwOf, list, manual, na, normalizeWords, notChecked, pass, plural, warn } from './helpers';

function duplicatesOf(map: Map<string, string[]>, hash: string, self: string): string[] {
  return (map.get(hash) || []).filter((p) => p !== self);
}

const GENERIC_ANCHOR = /^(click here|here|read more|more|learn more|this|this link|link|click|continue|details|see more|view more|go)$/i;

function latestDate(ctx: EvalContext): Date | null {
  const s = ctx.snap!;
  const dates: number[] = [];
  const push = (v: unknown) => { if (typeof v === 'string') { const t = Date.parse(v); if (!Number.isNaN(t)) dates.push(t); } };
  [s.publishedMeta, s.modifiedMeta, ...s.timeTags].forEach(push);
  for (const block of s.jsonLd) {
    const walk = (n: any, d = 0) => {
      if (!n || typeof n !== 'object' || d > 6) return;
      if (Array.isArray(n)) { n.forEach((x) => walk(x, d + 1)); return; }
      push(n.dateModified); push(n.datePublished);
      if (n['@graph']) walk(n['@graph'], d + 1);
    };
    walk(block.parsed);
  }
  return dates.length ? new Date(Math.max(...dates)) : null;
}

export const onPageEvaluators: Record<string, Evaluator> = {
  'on.unique_title': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      if (!s.title) return notChecked('The page has no title to compare.');
      if (ctx.site.compared === 0) return notChecked('No other page has been audited yet, so there is nothing to compare the title with.', { limitation: 'Compares against pages already audited.' });
      const dupes = duplicatesOf(ctx.site.titles, s.titleHash, ctx.page.path);
      const limitation = `Compared with ${plural(ctx.site.compared, 'audited page')}; pages not yet audited are not included.`;
      if (dupes.length) return fail(s.title, `Another page uses the same title: ${list(dupes, 4)}.`, { evidence: { duplicates: capList(dupes) }, limitation });
      return pass(s.title, 'No other audited page shares this title.', { limitation });
    },
  },

  'on.title_length': {
    needs: 'snap',
    run: (ctx) => {
      const t = ctx.snap!.title;
      if (!t) return absent(ctx, 'no title', 'The page has no title tag');
      const min = cfg(ctx, 'min', 30); const max = cfg(ctx, 'max', 60);
      const hardMin = cfg(ctx, 'hardMin', 10); const hardMax = cfg(ctx, 'hardMax', 70);
      const n = t.length;
      const actual = `${n} characters`;
      const ev = { title: t, length: n };
      if (n >= min && n <= max) return pass(actual, 'The title fits comfortably in search results.', { evidence: ev });
      if (n >= hardMin && n <= hardMax) return warn(actual, n < min ? `The title is short (${n}); aim for ${min}–${max} characters.` : `The title may be cut off (${n}); aim for ${min}–${max} characters.`, { evidence: ev });
      return fail(actual, n < hardMin ? `The title is far too short (${n} characters).` : `The title is far too long (${n} characters) and will be truncated.`, { evidence: ev });
    },
  },

  'on.meta_present': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      if (s.metaDescriptionCount === 0) return absent(ctx, 'none', 'The page has no meta description');
      if (!s.metaDescription) return fail('empty', 'The meta description tag is empty.');
      if (s.metaDescriptionCount > 1) return warn(`${s.metaDescriptionCount} tags`, 'The page has more than one meta description tag.');
      return pass(`${s.metaDescription.length} characters`, 'The page has a meta description.', { evidence: { metaDescription: s.metaDescription } });
    },
  },

  'on.meta_length': {
    needs: 'snap',
    run: (ctx) => {
      const d = ctx.snap!.metaDescription;
      if (!d) return ctx.snap!.metaDescriptionCount === 0 ? absent(ctx, 'none', 'The page has no meta description') : fail('empty', 'The meta description is empty.');
      const min = cfg(ctx, 'min', 70); const max = cfg(ctx, 'max', 160);
      const hardMin = cfg(ctx, 'hardMin', 40); const hardMax = cfg(ctx, 'hardMax', 200);
      const n = d.length;
      const actual = `${n} characters`;
      if (n >= min && n <= max) return pass(actual, 'The description is a good length.', { evidence: { length: n } });
      if (n >= hardMin && n <= hardMax) return warn(actual, n < min ? `The description is short (${n}); aim for ${min}–${max}.` : `The description may be cut off (${n}); aim for ${min}–${max}.`, { evidence: { length: n } });
      return fail(actual, n < hardMin ? `The description is far too short (${n} characters).` : `The description is far too long (${n} characters).`, { evidence: { length: n } });
    },
  },

  'on.single_h1': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const h1s = ctx.snap!.h1s;
      if (h1s.length === 0) return fail('no H1', 'The page has no H1 heading.');
      if (h1s.length > 1) return fail(`${h1s.length} H1s`, `The page has ${h1s.length} H1 headings: ${list(h1s.map((h) => `“${h}”`), 3)}.`, { evidence: { h1s } });
      if (!h1s[0]) return fail('empty H1', 'The H1 heading is empty.');
      return pass(`“${h1s[0]}”`, 'The page has one clear H1.', { evidence: { h1: h1s[0] } });
    },
  },

  'on.h1_keyword': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const kw = kwOf(ctx);
      if (!kw) return manual('No primary keyword is assigned to this page, so relevance cannot be judged. Set one in the page’s SEO settings.');
      const h1 = ctx.snap!.h1s[0] || '';
      if (h1.toLowerCase().includes(kw)) return pass(`“${h1}”`, `The H1 contains “${kw}”.`);
      return fail(`“${h1 || 'no H1'}”`, `The H1 does not contain the primary keyword “${kw}”.`);
    },
  },

  'on.h2_hierarchy': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const s = ctx.snap!;
      if (s.wordCount < 300) return na('The page is short, so sub-headings are not expected.');
      const h2 = s.headings.filter((h) => h.level === 2).length;
      if (h2 > 0) return pass(plural(h2, 'H2'), 'The content is divided into sections with H2 headings.');
      return warn('no H2', `This page has ${s.wordCount} words but no H2 headings to structure it.`);
    },
  },

  'on.h3_hierarchy': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const hs = ctx.snap!.headings;
      if (!hs.length) return na('The page has no headings.');
      const skips: string[] = [];
      let prev = 0;
      for (const h of hs) {
        if (prev && h.level > prev + 1) skips.push(`H${prev} → H${h.level} (“${h.text.slice(0, 40)}”)`);
        prev = h.level;
      }
      if (!skips.length) return pass('in order', 'Headings step down one level at a time.');
      return warn(plural(skips.length, 'skipped level'), `Heading levels are skipped: ${list(skips, 3)}.`, { evidence: { skips } });
    },
  },

  'on.primary_keyword': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const kw = kwOf(ctx);
      if (!kw) return manual('No primary keyword is assigned to this page. Set one in the page’s SEO settings.');
      const s = ctx.snap!;
      const where = { title: s.title.toLowerCase().includes(kw), h1: (s.h1s[0] || '').toLowerCase().includes(kw), description: s.metaDescription.toLowerCase().includes(kw) };
      const hit = Object.entries(where).filter(([, v]) => v).map(([k]) => k);
      const miss = Object.entries(where).filter(([, v]) => !v).map(([k]) => k);
      const actual = `in ${hit.length} of 3 (${list(hit) || 'none'})`;
      if (hit.length === 3) return pass(actual, `“${kw}” is in the title, H1 and meta description.`, { evidence: where });
      if (hit.length === 2) return warn(actual, `“${kw}” is missing from the ${miss[0]}.`, { evidence: where });
      return fail(actual, `“${kw}” is missing from the ${list(miss)}.`, { evidence: where });
    },
  },

  'on.secondary_keywords': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const kws = ctx.page.secondaryKeywords.map((k) => k.trim().toLowerCase()).filter(Boolean);
      if (!kws.length) return manual('No secondary keywords are assigned to this page.');
      const text = `${ctx.snap!.title} ${ctx.snap!.headings.map((h) => h.text).join(' ')} ${ctx.snap!.contentText}`.toLowerCase();
      const found = kws.filter((k) => text.includes(k));
      const missing = kws.filter((k) => !text.includes(k));
      const actual = `${found.length} of ${kws.length} present`;
      if (!missing.length) return pass(actual, 'Every secondary keyword appears on the page.');
      if (found.length) return warn(actual, `Not mentioned: ${list(missing)}.`, { evidence: { missing } });
      return fail(actual, `None of the secondary keywords appear: ${list(missing)}.`, { evidence: { missing } });
    },
  },

  'on.keyword_placement': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const kw = kwOf(ctx);
      if (!kw) return manual('No primary keyword is assigned to this page.');
      const s = ctx.snap!;
      const first100 = s.contentText.split(' ').slice(0, 100).join(' ').toLowerCase();
      const slug = ctx.page.path.toLowerCase();
      const where: Record<string, boolean> = {
        title: s.title.toLowerCase().includes(kw),
        h1: (s.h1s[0] || '').toLowerCase().includes(kw),
        'first 100 words': first100.includes(kw),
        url: slug.includes(kw.replace(/\s+/g, '-')) || normalizeWords(kw).every((w) => slug.includes(w)),
      };
      const missing = Object.entries(where).filter(([, v]) => !v).map(([k]) => k);
      const actual = `${4 - missing.length} of 4 places`;
      if (!missing.length) return pass(actual, `“${kw}” is in the title, H1, opening text and URL.`, { evidence: where });
      if (missing.length === 1) return warn(actual, `“${kw}” is missing from the ${missing[0]}.`, { evidence: where });
      return fail(actual, `“${kw}” is missing from: ${list(missing)}.`, { evidence: where });
    },
  },

  'on.cannibalization': {
    needs: 'none',
    run: (ctx) => {
      const kw = kwOf(ctx);
      if (!kw) return manual('No primary keyword is assigned to this page, so overlap with other pages cannot be checked.');
      const others = (ctx.site.keywords.get(kw) || []).filter((p) => p !== ctx.page.path);
      const limitation = 'Compares assigned keywords only. Whether two pages actually compete in search results needs a manual review (e.g. in Search Console).';
      if (others.length) return warn(`also on ${others.length} page${others.length === 1 ? '' : 's'}`, `The keyword “${kw}” is also the primary keyword of: ${list(others, 4)}.`, { evidence: { pages: capList(others) }, limitation });
      return pass('no overlap', `No other page has “${kw}” as its primary keyword.`, { limitation });
    },
  },

  'on.content_depth': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const t = ctx.page.pageType;
      if (t === 'legal' || t === 'contact' || t === 'category') return na(`Word count is not a quality signal for ${t} pages.`);
      const base = cfg(ctx, 'minWords', 300);
      const min = t === 'homepage' ? Math.round(base * 0.8) : t === 'pricing' || t === 'campaign' ? Math.round(base * 0.6) : t === 'glossary' ? Math.round(base * 0.7) : t === 'blog' ? base * 3 : base;
      const soft = Math.round(min / 2);
      const w = ctx.snap!.wordCount;
      const actual = `${w} words`;
      if (w >= min) return pass(actual, `The page has ${w} words (target ${min}+ for this page type).`);
      if (w >= soft) return warn(actual, `The page has ${w} words; aim for at least ${min}.`);
      return fail(actual, `The page has only ${w} words; aim for at least ${min}.`);
    },
  },

  'on.readability': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const ease = fleschReadingEase(ctx.snap!.contentText);
      if (ease === null) return notChecked('There is not enough running text to measure readability.');
      const good = cfg(ctx, 'good', 50); const poor = cfg(ctx, 'poor', 30);
      const actual = `Flesch ${ease}`;
      const limitation = 'Flesch reading ease is calibrated for English text.';
      if (ease >= good) return pass(actual, 'The text is easy to read.', { limitation });
      if (ease >= poor) return warn(actual, `The text is fairly hard to read (${ease}); shorter sentences and plainer words help.`, { limitation });
      return fail(actual, `The text is very hard to read (${ease}).`, { limitation });
    },
  },

  'on.url_keyword': {
    needs: 'none',
    run: (ctx) => {
      const kw = kwOf(ctx);
      if (!kw) return manual('No primary keyword is assigned to this page.');
      const slug = ctx.page.path.toLowerCase();
      const ok = slug.includes(kw.replace(/\s+/g, '-')) || normalizeWords(kw).every((w) => slug.includes(w));
      return ok ? pass(ctx.page.path, `The URL contains “${kw}”.`) : warn(ctx.page.path, `The URL does not contain the primary keyword “${kw}”.`);
    },
  },

  'on.internal_linking': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const good = cfg(ctx, 'good', 3);
      const inContent = new Set(ctx.snap!.links.filter((l) => l.internal && !l.inNav && l.abs).map((l) => l.abs));
      const n = inContent.size;
      const actual = plural(n, 'contextual internal link');
      if (n >= good) return pass(actual, `The content links to ${n} other pages of the site.`);
      if (n > 0) return warn(actual, `Only ${n} internal link${n === 1 ? '' : 's'} in the content; aim for ${good} or more.`);
      return fail('no contextual links', 'The content links to no other page of the site.');
    },
  },

  'on.external_linking': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const ext = new Set(ctx.snap!.links.filter((l) => !l.internal && l.kind === 'http' && !l.inNav && l.abs).map((l) => l.abs));
      if (ext.size > 0) return pass(plural(ext.size, 'external link'), 'The page cites outside sources.');
      return warn('no external links', 'The article links to no outside source; citing authoritative references builds trust.');
    },
  },

  'on.anchor_text': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const links = ctx.snap!.links.filter((l) => l.kind === 'http' || l.kind === 'other');
      if (!links.length) return na('The page has no links.');
      const bad = links.filter((l) => GENERIC_ANCHOR.test(l.text.trim()) || (!l.text.trim() && !l.ariaLabel));
      const ratio = bad.length / links.length;
      if (!bad.length) return pass('descriptive', 'Link text describes the destination.');
      const actual = `${bad.length} of ${links.length} unclear`;
      const examples = list(bad.map((b) => `“${b.text || '(no text)'}” → ${b.href}`), 3);
      if (ratio <= 0.2) return warn(actual, `Some links have unclear text: ${examples}.`, { evidence: { examples: bad.slice(0, 10).map((b) => ({ text: b.text, href: b.href })) } });
      return fail(actual, `Many links have unclear text: ${examples}.`, { evidence: { examples: bad.slice(0, 10).map((b) => ({ text: b.text, href: b.href })) } });
    },
  },

  'on.faq': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => (ctx.snap!.hasFaqSection
      ? pass('FAQ present', 'The page has an FAQ section.')
      : warn('no FAQ', 'There is no FAQ section. This is a recommendation, not a requirement; add one if visitors ask common questions.')),
  },

  'on.freshness': {
    needs: 'snap',
    run: (ctx) => {
      const d = latestDate(ctx);
      if (!d) return manual('No publication or modified date was found on the page. Add one so freshness can be tracked.');
      const maxMonths = cfg(ctx, 'maxAgeMonths', 18);
      const months = (ctx.now.getTime() - d.getTime()) / (30.44 * 86400000);
      const actual = `${d.toISOString().slice(0, 10)} (${Math.round(months)} months ago)`;
      if (months <= maxMonths) return pass(actual, 'The content was updated recently enough.');
      return warn(actual, `The content was last dated ${Math.round(months)} months ago; consider reviewing it.`);
    },
  },

  'on.duplicate_content': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const s = ctx.snap!;
      if (!s.bodyHash) return notChecked('The page has too little text to compare with other pages.');
      if (ctx.site.compared === 0) return notChecked('No other page has been audited yet to compare with.');
      const dupes = duplicatesOf(ctx.site.bodies, s.bodyHash, ctx.page.path);
      const limitation = 'Detects identical text between audited pages only; text copied from other websites needs a manual review.';
      if (dupes.length) return fail('identical text', `This page’s text is identical to: ${list(dupes, 4)}.`, { evidence: { duplicates: capList(dupes) }, limitation });
      return pass('no exact duplicates', 'No other audited page has identical text.', { limitation });
    },
  },

  'on.formatting': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const s = ctx.snap!;
      if (s.wordCount < 100) return na('The page has too little text for formatting to matter.');
      const max = cfg(ctx, 'maxAvgParagraphWords', 90);
      const problems: string[] = [];
      if (s.paragraphs.avgWords > max) problems.push(`paragraphs average ${s.paragraphs.avgWords} words`);
      if (s.wordCount > 400 && s.headings.filter((h) => h.level >= 2).length === 0 && s.lists === 0) problems.push('no sub-headings or lists');
      if (!problems.length) return pass(`${s.paragraphs.avgWords} words per paragraph`, 'The text is broken up and easy to scan.');
      return warn(list(problems), `The text is hard to scan: ${list(problems)}.`);
    },
  },

  'on.conversion_content': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      if (!CONVERSION_TYPES.includes(ctx.page.pageType)) return na('This page type is not meant to convert visitors.');
      const c = ctx.snap!.ctaTexts;
      if (c.length) return pass(plural(c.length, 'call to action'), `The page offers a clear next step: ${list(c.map((x) => `“${x}”`), 3)}.`);
      return fail('no call to action', 'No clear call to action (demo, trial, contact, pricing…) was found.');
    },
  },
};
