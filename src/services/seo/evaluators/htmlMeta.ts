import { EDITORIAL_TYPES } from '../pageTypes';
import { Evaluator } from './types';
import { absent, capList, fail, list, na, notChecked, pass, plural, warn } from './helpers';

const LANG_OK = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;

export const htmlEvaluators: Record<string, Evaluator> = {
  'html.title_exists': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      if (s.titleCount === 0) return absent(ctx, 'none', 'The document has no <title> tag');
      if (!s.title) return fail('empty', 'The <title> tag is empty.');
      if (s.titleCount > 1) return warn(`${s.titleCount} titles`, 'The document has more than one <title> tag.');
      return pass(`“${s.title}”`, 'The document has one title.', { evidence: { title: s.title } });
    },
  },

  'html.meta_unique': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      if (!s.metaDescription) return notChecked('The page has no meta description to compare.');
      if (ctx.site.compared === 0) return notChecked('No other page has been audited yet to compare with.');
      const dupes = (ctx.site.descriptions.get(s.descHash) || []).filter((p) => p !== ctx.page.path);
      const limitation = `Compared with ${plural(ctx.site.compared, 'audited page')}; pages not yet audited are not included.`;
      if (dupes.length) return fail(`${s.metaDescription.slice(0, 70)}…`, `Another page uses the same meta description: ${list(dupes, 4)}.`, { evidence: { duplicates: capList(dupes) }, limitation });
      return pass('unique', 'No other audited page shares this description.', { limitation });
    },
  },

  'html.lang': {
    needs: 'snap',
    run: (ctx) => {
      const l = ctx.snap!.lang;
      if (!l) return absent(ctx, 'none', 'The <html> element has no lang attribute');
      if (!LANG_OK.test(l)) return warn(l, `“${l}” is not a valid language code.`);
      return pass(l, 'The page declares its language.');
    },
  },

  'html.img_alt': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const imgs = ctx.snap!.images.filter((i) => i.src && !(i.role === 'presentation' || i.role === 'none' || i.ariaHidden));
      if (!imgs.length) return na('The page has no informative images.');
      const missing = imgs.filter((i) => i.alt === null);
      const junk = imgs.filter((i) => i.alt !== null && i.alt.trim() !== '' && /^(image|img|photo|picture|graphic|banner|logo)?\s*\d*$/i.test(i.alt.trim()));
      const file = (i: { src: string }) => i.src.split('/').pop()?.split('?')[0] || i.src;
      if (missing.length) return fail(`${missing.length} of ${imgs.length} missing alt`, `Images without an alt attribute: ${list(missing.map(file), 4)}.`, { evidence: { missing: missing.slice(0, 25).map((i) => i.src) } });
      if (junk.length) return warn(`${junk.length} generic alt`, `Alt text is too generic on: ${list(junk.map(file), 4)}.`, { evidence: { generic: junk.slice(0, 25).map((i) => ({ src: i.src, alt: i.alt })) } });
      return pass(`${imgs.length} images`, 'Every informative image has alt text.');
    },
  },

  'html.anchor_href': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const links = ctx.snap!.links;
      if (!links.length) return na('The page has no links.');
      const bad = links.filter((l) => l.kind === 'empty' || l.kind === 'javascript' || l.href === '#');
      if (!bad.length) return pass(`${links.length} links`, 'Every link has a real destination.');
      return fail(`${bad.length} of ${links.length} invalid`, `Links without a real destination: ${list(bad.map((b) => `“${b.text || '(no text)'}” → ${b.href || '(empty)'}`), 4)}.`, { evidence: { invalid: bad.slice(0, 25).map((b) => ({ text: b.text, href: b.href })) } });
    },
  },

  'html.semantic': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const sem = ctx.snap!.semantic;
      const missing = (['main', 'nav', 'header', 'footer'] as const).filter((k) => sem[k] === 0);
      const extra: string[] = [];
      if (sem.main > 1) extra.push('more than one <main>');
      if (!missing.length && !extra.length) return pass('landmarks present', 'The page uses <main>, <nav>, <header> and <footer>.', { evidence: sem });
      return warn(list([...missing.map((m) => `no <${m}>`), ...extra]), `Semantic landmarks to add or fix: ${list([...missing.map((m) => `<${m}>`), ...extra])}.`, { evidence: sem });
    },
  },

  'html.open_graph': {
    needs: 'snap',
    run: (ctx) => {
      const og = ctx.snap!.og;
      const need = ['title', 'description', 'image'];
      const missing = need.filter((k) => !og[k]);
      if (missing.length === need.length) return absent(ctx, 'none', 'The page has no Open Graph tags');
      if (missing.length) return warn(`${need.length - missing.length} of 3`, `Open Graph tags missing: ${list(missing.map((m) => `og:${m}`))}.`, { evidence: og });
      return pass('title, description, image', 'The page has the Open Graph tags for social cards.', { evidence: og });
    },
  },

  'html.twitter_card': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      if (s.twitter.card) return pass(s.twitter.card, 'The page declares a Twitter/X card type.', { evidence: s.twitter });
      if (Object.keys(s.og).length) return warn('no twitter:card', 'X falls back to Open Graph tags, but adding twitter:card gives control over the card style.');
      return absent(ctx, 'none', 'The page has no Twitter/X card tags');
    },
  },
};

export const contentEvaluators: Record<string, Evaluator> = {
  'content.primary_keyword_assigned': {
    needs: 'none',
    run: (ctx) => (ctx.page.targetKeyword?.trim()
      ? pass(ctx.page.targetKeyword.trim(), 'A primary keyword is assigned to this page.')
      : warn('not set', 'No primary keyword is assigned, so keyword checks cannot run. Set one in the page’s SEO settings.')),
  },
  'content.secondary_assigned': {
    needs: 'none',
    run: (ctx) => (ctx.page.secondaryKeywords.length
      ? pass(plural(ctx.page.secondaryKeywords.length, 'keyword'), 'Secondary keywords are assigned.')
      : warn('none', 'No secondary keywords are assigned to this page.')),
  },
  'content.readable_structured': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const s = ctx.snap!;
      if (s.wordCount < 100) return na('The page has too little text to assess structure.');
      const subheads = s.headings.filter((h) => h.level >= 2).length;
      const problems: string[] = [];
      if (s.wordCount > 300 && subheads === 0) problems.push('no sub-headings');
      if (s.paragraphs.longest > 200) problems.push(`a ${s.paragraphs.longest}-word paragraph`);
      return problems.length ? warn(list(problems), `Structure can be improved: ${list(problems)}.`) : pass(`${subheads} sub-headings`, 'The content is organised into readable sections.');
    },
  },
  'content.trust_info': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const s = ctx.snap!;
      const schemaHas = s.jsonLd.some((j) => j.types.some((t) => /^(Person|Organization|LocalBusiness|Corporation)$/.test(t)) || /"author"|"publisher"/.test(j.raw));
      const aboutLink = s.links.some((l) => l.internal && /\b(about|team|company|contact)\b/i.test(`${l.text} ${l.href}`));
      const signals = [s.authorMeta && 'author meta', schemaHas && 'author/organisation markup', aboutLink && 'link to about/contact'].filter(Boolean) as string[];
      if (signals.length) return pass(list(signals), 'The page shows who is behind it.');
      return warn('none found', EDITORIAL_TYPES.includes(ctx.page.pageType) ? 'No author or organisation information was found; add a byline and author profile.' : 'No company or expertise information was found on the page.');
    },
  },
};

export const linkEvaluators: Record<string, Evaluator> = {
  'link.redirects': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      if (!ctx.internalLinks) return notChecked('Internal link checking is switched off in the audit settings.');
      const hopping = ctx.internalLinks.filter((p) => p.redirects > 0);
      if (!hopping.length) return pass('none', 'The internal links checked point straight at their destination.');
      return warn(plural(hopping.length, 'link'), `Links that redirect: ${list(hopping.map((h) => `${h.url} → ${h.finalUrl}`), 3)}.`, { evidence: { redirecting: hopping.slice(0, 25) } });
    },
  },
  'link.orphan': {
    needs: 'none',
    run: () => notChecked('Whether other pages link here needs a crawl of the whole site, which this audit does not perform.', { limitation: 'No site-wide link graph is available.' }),
  },
  'link.nav_accessible': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const nav = ctx.snap!.links.filter((l) => l.inNav);
      if (!nav.length) return na('No navigation links were found.');
      const bad = nav.filter((l) => !l.text.trim() && !l.ariaLabel);
      if (!bad.length) return pass(`${nav.length} links`, 'Every navigation link has a readable name.');
      return warn(`${bad.length} unnamed`, `Navigation links with no text or aria-label: ${list(bad.map((b) => b.href), 4)}.`, { evidence: { links: bad.slice(0, 25).map((b) => b.href) } });
    },
  },
  'link.rel_security': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const blank = ctx.snap!.links.filter((l) => l.target === '_blank' && l.kind === 'http');
      if (!blank.length) return pass('none open new tabs', 'No links open in a new tab.');
      const bad = blank.filter((l) => !/\bnoopener\b/.test(l.rel) && !/\bnoreferrer\b/.test(l.rel));
      if (!bad.length) return pass(`${blank.length} new-tab links`, 'New-tab links carry rel="noopener".');
      return warn(`${bad.length} of ${blank.length} missing`, `target="_blank" links without rel="noopener": ${list(bad.map((b) => b.href), 3)}.`, { evidence: { links: bad.slice(0, 25).map((b) => b.href) } });
    },
  },
};
