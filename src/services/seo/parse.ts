import crypto from 'crypto';
import * as cheerio from 'cheerio';

/** Everything the rule evaluators need to know about one fetched page, extracted once. */
export interface HeadingInfo { level: number; text: string }
export interface LinkInfo {
  href: string; abs: string | null; text: string; rel: string; target: string; ariaLabel: string;
  internal: boolean; inNav: boolean; imageOnly: boolean; kind: 'http' | 'mailto' | 'tel' | 'anchor' | 'javascript' | 'empty' | 'other';
}
export interface ImageInfo {
  src: string; abs: string | null; alt: string | null; width: string; height: string; loading: string;
  role: string; ariaHidden: boolean; ext: string; index: number; inPicture: boolean; hasSrcset: boolean; fetchPriority: string; hasAspectRatio: boolean;
}
export interface JsonLdBlock { raw: string; parsed?: any; error?: string; types: string[] }

export interface PageSnapshot {
  title: string; titleCount: number;
  metaDescription: string; metaDescriptionCount: number;
  canonicals: string[];
  robotsMeta: string[];      // content of every <meta name=robots|googlebot>
  viewport: string; lang: string; charset: string;
  headings: HeadingInfo[]; h1s: string[];
  links: LinkInfo[]; images: ImageInfo[];
  jsonLd: JsonLdBlock[];
  hreflang: Array<{ lang: string; href: string }>;
  og: Record<string, string>; twitter: Record<string, string>;
  semantic: Record<'main' | 'nav' | 'header' | 'footer' | 'article' | 'section' | 'aside', number>;
  contentText: string; wordCount: number;
  paragraphs: { count: number; avgWords: number; longest: number }; lists: number; tables: number;
  ctaTexts: string[]; hasFaqSection: boolean;
  timeTags: string[]; authorMeta: string; publishedMeta: string; modifiedMeta: string;
  mixedContent: string[]; scriptCount: number; inlineScriptCount: number;
  spaShell: boolean; bodyTextLength: number;
  titleHash: string; descHash: string; bodyHash: string;
}

const sha = (s: string) => crypto.createHash('sha1').update(s).digest('hex');
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const lower = (s: string) => clean(s).toLowerCase();
const GENERIC_ROOTS = ['#root', '#app', '#__next', '#__nuxt', '#svelte', '[data-reactroot]'];
const CTA_WORDS = /\b(get started|start (free|now|trial)|free trial|book (a )?(demo|call)|request (a )?(demo|quote)|schedule (a )?(demo|call)|sign ?up|contact (us|sales)|talk to (us|sales)|buy now|subscribe|download|try (it )?(free|now)|see pricing|view pricing|learn more|apply now|join)\b/i;

function absolute(href: string, base: string): string | null {
  try { return new URL(href, base).toString(); } catch { return null; }
}

const normHost = (h: string) => h.replace(/^www\./i, '').toLowerCase();

export function parseHtml(html: string, pageUrl: string): PageSnapshot {
  const $ = cheerio.load(html || '');
  const baseHref = $('base[href]').first().attr('href');
  const base = (baseHref && absolute(baseHref, pageUrl)) || pageUrl;
  let pageHost = '';
  try { pageHost = normHost(new URL(pageUrl).hostname); } catch { /* keep empty */ }

  // ── head ──
  const titles = $('head title, title').toArray().map((e) => clean($(e).text()));
  const descs = $('meta[name="description" i]').toArray().map((e) => clean($(e).attr('content') || ''));
  const canonicals = $('link[rel~="canonical" i]').toArray().map((e) => clean($(e).attr('href') || ''));
  const robotsMeta = $('meta[name="robots" i], meta[name="googlebot" i]').toArray().map((e) => lower($(e).attr('content') || ''));
  const meta = (sel: string) => clean($(sel).first().attr('content') || '');
  const og: Record<string, string> = {};
  $('meta[property^="og:" i]').each((_, e) => { og[($(e).attr('property') || '').toLowerCase().slice(3)] = clean($(e).attr('content') || ''); });
  const twitter: Record<string, string> = {};
  $('meta[name^="twitter:" i]').each((_, e) => { twitter[($(e).attr('name') || '').toLowerCase().slice(8)] = clean($(e).attr('content') || ''); });
  const hreflang = $('link[rel~="alternate" i][hreflang]').toArray()
    .map((e) => ({ lang: clean($(e).attr('hreflang') || ''), href: clean($(e).attr('href') || '') }));

  // ── JSON-LD ──
  const jsonLd: JsonLdBlock[] = $('script[type="application/ld+json" i]').toArray().map((e) => {
    const raw = $(e).contents().text().trim();
    try {
      const parsed = JSON.parse(raw);
      const types: string[] = [];
      const walk = (node: any, depth = 0) => {
        if (!node || typeof node !== 'object' || depth > 6) return;
        if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
        const t = node['@type'];
        if (typeof t === 'string') types.push(t); else if (Array.isArray(t)) t.forEach((x) => typeof x === 'string' && types.push(x));
        if (node['@graph']) walk(node['@graph'], depth + 1);
      };
      walk(parsed);
      return { raw: raw.slice(0, 20000), parsed, types };
    } catch (err: any) {
      return { raw: raw.slice(0, 2000), error: String(err?.message || 'Invalid JSON'), types: [] };
    }
  });

  // ── remove non-content before reading text ──
  const $body = cheerio.load($.html());
  $body('script, style, noscript, template, svg').remove();
  const bodyTextLength = clean($body('body').text()).length;

  // ── headings ──
  const headings: HeadingInfo[] = $body('h1, h2, h3, h4, h5, h6').toArray()
    .map((e) => ({ level: Number((e as any).tagName.slice(1)), text: clean($body(e).text()) }));

  // ── links ──
  const navScopes = 'nav, header, footer, [role="navigation"]';
  const links: LinkInfo[] = $('a').toArray().map((e) => {
    const $e = $(e);
    const href = ($e.attr('href') ?? '').trim();
    const rawText = clean($e.text());
    const imgAlt = clean($e.find('img[alt]').first().attr('alt') || '');
    let kind: LinkInfo['kind'] = 'http';
    let abs: string | null = null;
    if (!$e.is('[href]') || href === '') kind = 'empty';
    else if (href.startsWith('#')) kind = 'anchor';
    else if (/^javascript:/i.test(href)) kind = 'javascript';
    else if (/^mailto:/i.test(href)) kind = 'mailto';
    else if (/^tel:/i.test(href)) kind = 'tel';
    else { abs = absolute(href, base); kind = abs && /^https?:/i.test(abs) ? 'http' : 'other'; }
    let internal = false;
    if (kind === 'http' && abs) { try { internal = normHost(new URL(abs).hostname) === pageHost; } catch { /* external */ } }
    return {
      href, abs, text: rawText || imgAlt, rel: lower($e.attr('rel') || ''), target: lower($e.attr('target') || ''),
      ariaLabel: clean($e.attr('aria-label') || ''), internal, kind,
      inNav: $e.closest(navScopes).length > 0, imageOnly: !rawText && $e.find('img').length > 0,
    };
  });

  // ── images ──
  const images: ImageInfo[] = $('img').toArray().map((e, index) => {
    const $e = $(e);
    const src = ($e.attr('src') || $e.attr('data-src') || '').trim();
    const abs = src && !src.startsWith('data:') ? absolute(src, base) : null;
    let ext = '';
    if (abs) { try { ext = (new URL(abs).pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1] || '').toLowerCase(); } catch { /* none */ } }
    else if (src.startsWith('data:')) ext = (src.match(/^data:image\/([a-z0-9+.-]+)/i)?.[1] || '').toLowerCase().replace('svg+xml', 'svg');
    return {
      src, abs, alt: $e.is('[alt]') ? ($e.attr('alt') ?? '') : null,
      width: ($e.attr('width') || '').trim(), height: ($e.attr('height') || '').trim(), loading: lower($e.attr('loading') || ''),
      role: lower($e.attr('role') || ''), ariaHidden: ($e.attr('aria-hidden') || '') === 'true', ext, index,
      inPicture: $e.parent().is('picture'), hasSrcset: !!$e.attr('srcset'), fetchPriority: lower($e.attr('fetchpriority') || ''),
      hasAspectRatio: /aspect-ratio/i.test($e.attr('style') || ''),
    };
  });

  // ── visible content ──
  const $main = cheerio.load($body.html());
  const scope = $main('main').length ? $main('main').first() : $main('article').length ? $main('article').first() : $main('body');
  const content = cheerio.load(scope.html() || '');
  if (!$main('main').length && !$main('article').length) content('nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]').remove();
  const contentText = clean(content.root().text());
  const wordCount = contentText ? contentText.split(' ').filter(Boolean).length : 0;
  const paras = content('p').toArray().map((e) => clean(content(e).text()).split(' ').filter(Boolean).length).filter((n) => n > 0);

  const ctaTexts = Array.from(new Set(
    $body('a, button').toArray().map((e) => clean($body(e).text())).filter((t) => t && t.length <= 60 && CTA_WORDS.test(t)),
  )).slice(0, 12);

  const hasFaqSection = headings.some((h) => /\bfaq|frequently asked|common questions\b/i.test(h.text))
    || jsonLd.some((j) => j.types.includes('FAQPage'));

  const mixedContent: string[] = [];
  if (/^https:/i.test(pageUrl)) {
    $('img[src], script[src], iframe[src], link[rel~="stylesheet"][href], audio[src], video[src], source[src]').each((_, e) => {
      const v = ($(e).attr('src') || $(e).attr('href') || '').trim();
      if (/^http:\/\//i.test(v)) mixedContent.push(v);
    });
  }

  const scripts = $('script').toArray();
  const rootShell = GENERIC_ROOTS.some((sel) => $(sel).length > 0 && clean($(sel).first().text()).length < 20);
  const spaShell = (rootShell || bodyTextLength < 200) && scripts.some((s) => !!$(s).attr('src')) && wordCount < 60;

  return {
    title: titles[0] || '', titleCount: titles.length,
    metaDescription: descs[0] || '', metaDescriptionCount: descs.length,
    canonicals, robotsMeta,
    viewport: meta('meta[name="viewport" i]'), lang: clean($('html').attr('lang') || ''),
    charset: clean($('meta[charset]').attr('charset') || ''),
    headings, h1s: headings.filter((h) => h.level === 1).map((h) => h.text),
    links, images, jsonLd, hreflang, og, twitter,
    semantic: {
      main: $('main').length, nav: $('nav').length, header: $('header').length, footer: $('footer').length,
      article: $('article').length, section: $('section').length, aside: $('aside').length,
    },
    contentText, wordCount,
    paragraphs: { count: paras.length, avgWords: paras.length ? Math.round(paras.reduce((a, b) => a + b, 0) / paras.length) : 0, longest: paras.length ? Math.max(...paras) : 0 },
    lists: content('ul, ol').length, tables: content('table').length,
    ctaTexts, hasFaqSection,
    timeTags: $('time[datetime]').toArray().map((e) => clean($(e).attr('datetime') || '')).filter(Boolean),
    authorMeta: meta('meta[name="author" i]'),
    publishedMeta: meta('meta[property="article:published_time" i]'),
    modifiedMeta: meta('meta[property="article:modified_time" i]'),
    mixedContent: Array.from(new Set(mixedContent)).slice(0, 20),
    scriptCount: scripts.length, inlineScriptCount: scripts.filter((s) => !$(s).attr('src')).length,
    spaShell, bodyTextLength,
    titleHash: titles[0] ? sha(lower(titles[0])) : '',
    descHash: descs[0] ? sha(lower(descs[0])) : '',
    bodyHash: wordCount >= 30 ? sha(lower(contentText).slice(0, 20000)) : '',
  };
}

// ── readability ────────────────────────────────────────────────────────────────────────────────
function syllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  const groups = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '').match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

/** Flesch reading ease (English). 60–70 is plain English; below 30 is very hard to read. null when there is too little text. */
export function fleschReadingEase(text: string): number | null {
  const sentences = text.split(/[.!?]+(?:\s|$)/).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 3);
  const words = text.split(/\s+/).filter((w) => /[a-z]/i.test(w));
  if (words.length < 100 || sentences.length < 3) return null;
  const syl = words.reduce((n, w) => n + syllables(w), 0);
  const score = 206.835 - 1.015 * (words.length / sentences.length) - 84.6 * (syl / words.length);
  return Math.round(Math.max(0, Math.min(100, score)));
}

export const sameUrl = (a: string, b: string): boolean => {
  try {
    const x = new URL(a); const y = new URL(b);
    const path = (u: URL) => u.pathname.replace(/\/+$/, '') || '/';
    return normHost(x.hostname) === normHost(y.hostname) && path(x) === path(y) && x.search === y.search;
  } catch { return false; }
};
