import sanitizeHtml from 'sanitize-html';

/**
 * Builds the <head> tags a crawler needs for ONE blog post (title, description,
 * canonical, Open Graph, Twitter card, JSON-LD) and injects them into the
 * frontend's index.html. Social crawlers (WhatsApp, LinkedIn, X, Facebook)
 * do not run JavaScript, so these tags must be in the HTML the server sends.
 *
 * Pure functions only: no database, no network. Everything user-controlled is
 * escaped (HTML context) or made script-safe (JSON-LD context).
 */

export interface SeoPost {
  slug: string;
  title: string;
  subtitle?: string;
  excerpt?: string;
  coverImage?: { url?: string; alt?: string } | null;
  author?: { name?: string } | null;
  category?: { name?: string } | null;
  tags?: string[];
  seo?: { title?: string; description?: string } | null;
  publishedAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

export interface SeoContext {
  siteUrl: string;  // public origin of the website, no trailing slash
  siteName: string; // e.g. "Cubigent"
}

export interface SeoHead {
  title: string;
  description: string;
  canonical: string;
  html: string;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** JSON that is safe inside <script type="application/ld+json">: no way to close the tag early. */
export function jsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.-]+$/, '') + '…';
}

/** Only absolute http(s) URLs, or site-relative paths, are allowed as images. Anything else (javascript:, data:, junk) is dropped. */
export function absoluteUrl(url: string | undefined | null, siteUrl: string): string {
  const u = (url || '').trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('//')) return `https:${u}`;
  if (u.startsWith('/')) return `${siteUrl}${u}`;
  return '';
}

function iso(d: Date | string | null | undefined): string {
  if (!d) return '';
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? '' : t.toISOString();
}

export function buildSeoHead(post: SeoPost, ctx: SeoContext): SeoHead {
  const siteUrl = ctx.siteUrl.replace(/\/+$/, '');
  const canonical = `${siteUrl}/blog/${encodeURIComponent(post.slug)}`;

  const title = clip(post.seo?.title || post.title || ctx.siteName, 70);
  const description = clip(post.seo?.description || post.excerpt || post.subtitle || '', 200);
  const image = absoluteUrl(post.coverImage?.url, siteUrl);
  const imageAlt = clip(post.coverImage?.alt || post.title || '', 150);
  const published = iso(post.publishedAt);
  const modified = iso(post.updatedAt) || published;
  const authorName = post.author?.name?.trim() || '';
  const category = post.category?.name?.trim() || '';
  const tags = (post.tags || []).filter(Boolean).slice(0, 10);

  const meta = (attr: 'name' | 'property', key: string, value: string) =>
    value ? `    <meta ${attr}="${key}" content="${escapeHtml(value)}" />` : '';

  const ld: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: clip(post.title, 110),
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonical },
    publisher: { '@type': 'Organization', name: ctx.siteName, url: ctx.siteUrl },
  };
  if (description) ld.description = description;
  if (image) ld.image = [image];
  if (published) ld.datePublished = published;
  if (modified) ld.dateModified = modified;
  if (authorName) ld.author = { '@type': 'Person', name: authorName };
  if (category) ld.articleSection = category;
  if (tags.length) ld.keywords = tags.join(', ');

  const lines = [
    `    <title>${escapeHtml(title)}</title>`,
    meta('name', 'description', description),
    `    <link rel="canonical" href="${escapeHtml(canonical)}" />`,
    `    <meta name="robots" content="index,follow,max-image-preview:large" />`,
    meta('property', 'og:type', 'article'),
    meta('property', 'og:site_name', ctx.siteName),
    meta('property', 'og:title', title),
    meta('property', 'og:description', description),
    `    <meta property="og:url" content="${escapeHtml(canonical)}" />`,
    meta('property', 'og:image', image),
    image ? meta('property', 'og:image:alt', imageAlt) : '',
    meta('property', 'article:published_time', published),
    meta('property', 'article:modified_time', modified),
    meta('property', 'article:author', authorName),
    meta('property', 'article:section', category),
    ...tags.map((t) => meta('property', 'article:tag', t)),
    meta('name', 'twitter:card', image ? 'summary_large_image' : 'summary'),
    meta('name', 'twitter:title', title),
    meta('name', 'twitter:description', description),
    meta('name', 'twitter:image', image),
    `    <script type="application/ld+json">${jsonForScript(ld)}</script>`,
  ].filter(Boolean);

  return { title, description, canonical, html: lines.join('\n') };
}

/**
 * Insert the tags into the frontend shell. Existing generic <title>, description,
 * canonical, og:*, twitter:* and article:* tags are removed first so crawlers
 * never see two conflicting values.
 */
export function injectSeo(shellHtml: string, head: SeoHead): string {
  if (!/<\/head>/i.test(shellHtml)) throw new Error('Shell has no </head>');

  let html = shellHtml
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
    .replace(/<meta\b[^>]*\bname=["']description["'][^>]*>/gi, '')
    .replace(/<meta\b[^>]*\b(?:property|name)=["'](?:og|twitter|article):[^"']*["'][^>]*>/gi, '')
    .replace(/<link\b[^>]*\brel=["']canonical["'][^>]*>/gi, '')
    // The post's own robots tag is added below; a shell that already has one would give crawlers two.
    .replace(/<meta\b[^>]*\bname=["'](?:robots|googlebot)["'][^>]*>/gi, '');

  // Function replacement on purpose: a string replacement would treat "$&" or
  // "$1" inside a post title as special patterns and corrupt the output.
  return html.replace(/<\/head>/i, () => `${head.html}\n  </head>`);
}


/**
 * Replace what is inside <div id="root">…</div> with `bodyHtml`. The frontend mounts with createRoot, so React
 * simply replaces this markup when it loads; only crawlers (which read the raw HTML) depend on it.
 * Counts nested <div>s instead of using a lazy regex, so a shell whose root already holds a whole page is handled.
 * Returns the HTML unchanged when there is no root element.
 */
export function injectBody(shellHtml: string, bodyHtml: string): string {
  const open = /<div\b[^>]*\bid=["']root["'][^>]*>/i.exec(shellHtml);
  if (!open) return shellHtml;
  const start = open.index + open[0].length;
  const tag = /<div\b|<\/div\s*>/gi;
  tag.lastIndex = start;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(shellHtml))) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (depth === 0) return shellHtml.slice(0, start) + bodyHtml + shellHtml.slice(m.index);
  }
  return shellHtml;
}

/**
 * The readable article for crawlers: the post's own heading and its sanitised body. Without it the HTML a crawler
 * receives holds whatever page the shell was taken from (the home page), so every post looked like a copy of it.
 */
export function buildArticleBody(post: Pick<SeoPost, 'title' | 'subtitle' | 'excerpt'> & { content?: string }): string {
  const clean = sanitizeHtml(String(post.content || ''), {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, 'h2', 'h3', 'img', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    allowedAttributes: { a: ['href'], img: ['src', 'alt'] },
    allowedSchemes: ['https', 'http', 'mailto'],
    allowProtocolRelative: false,
    nestingLimit: 24,
    transformTags: { h1: 'h2' }, // the page keeps exactly one <h1>: the post title
  });
  const lead = post.subtitle || post.excerpt;
  return `<main><article><h1>${escapeHtml(post.title)}</h1>${lead ? `<p>${escapeHtml(lead)}</p>` : ''}${clean}</article></main>`;
}
