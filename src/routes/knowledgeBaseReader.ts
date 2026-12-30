import { Request, Response, Router } from 'express';
import { Filter } from 'mongodb';
import { rateLimit } from '../middleware/rateLimit';
import { requireKnowledgeBaseStaff } from '../services/knowledgeBase/access';
import { escapeHtml, jsonForScript } from '../services/blogSeo';
import { KbError, plain, renderMedia } from '../services/knowledgeBase/content';
import { Article, Category, Visibility, db, kbBase, legacyBase, objectId, pageInput, prepareKb, sitemapChunk, sitemapFilter } from '../services/knowledgeBase/store';
import { categoryPath, kbHandler } from './knowledgeBaseAdmin';
import { getSiteUrl } from './blogSeo';
import { questionAnswers, questionSuggestions } from '../services/knowledgeBase/answers';

const reader = Router();
export const knowledgeBasePages = Router();
const limit = rateLimit({ name: 'kb-read', windowMs: 60_000, max: 180 });
const segment = /^[a-z0-9][a-z0-9-]{0,159}$/;

function preventCaching(_req: Request, res: Response, next: () => void) {
  res.set('Cache-Control', 'private, no-store');
  res.vary('Authorization');
  next();
}

reader.use(preventCaching, limit, (req, res, next) => {
  switch (req.query.audience) {
    case undefined:
    case 'public':
      next(); break;
    case 'staff':
      res.set('X-Robots-Tag', 'noindex, nofollow');
      requireKnowledgeBaseStaff(req, res, next); break;
    default:
      res.status(400).json({ message: 'Invalid reader audience.' });
  }
});

function audience(req: Request): Visibility[] {
  if (req.query.audience === 'staff') return ['public', 'authenticated', 'internal'];
  return ['public'];
}

const access = (visibility: Visibility[]): Filter<Article> => ({ 'live.visibility': { $in: visibility } });
const publicAccess = access(['public']);
const listingFields = { pendingEvents: 0, publishReceipts: 0, 'live.revisionId': 0, 'live.fingerprint': 0, 'live.body': 0, 'live.categoryText': 0, 'live.tagText': 0,
  'live.tagIds': 0, paths: 0, publicAliases: 0, working: 0, workingRevisionId: 0, ownerId: 0, lockVersion: 0,
  revisionNo: 0, status: 0, updatedAt: 0, createdAt: 0, deletedAt: 0 };

function card(item: Article) {
  const live = item.live!;
  return { id: item._id, title: live.title, summary: live.summary,
    path: live.path, updatedAt: live.lastmod, visibility: live.visibility };
}

async function listing(filter: Filter<Article>, query: Record<string, unknown>, search = '') {
  const { page, limit: pageSize, skip } = pageInput(query);
  const text = search.trim();
  const selector = text ? { ...filter, $text: { $search: text } } : filter;
  const store = db().articles;
  const cursor = store.find(selector, { projection: listingFields });
  const [results, total] = await Promise.all([
    cursor.sort(text ? { score: { $meta: 'textScore' }, _id: 1 } : { 'live.lastmod': -1, _id: 1 })
      .skip(skip).limit(pageSize).toArray(),
    store.countDocuments(selector),
  ]);
  return { items: results.map(card), total, page, limit: pageSize };
}

async function categoryTree(visibility: Visibility[]) {
  const c = db();
  const [counts, categories] = await Promise.all([
    c.articles.aggregate<{ _id: { root: Category['_id']; sub: Category['_id'] | null }; count: number }>([
      { $match: access(visibility) },
      { $group: { _id: { root: '$live.categoryId', sub: '$live.subcategoryId' }, count: { $sum: 1 } } },
    ]).toArray(),
    c.categories.find({ active: true }).sort({ sortOrder: 1, name: 1 }).toArray(),
  ]);
  return categories.filter(category => !category.parentId).flatMap(root => {
    const countsForRoot = counts.filter(item => item._id.root.equals(root._id));
    if (!countsForRoot.length) return [];
    const rootPath = `${kbBase}/${root.slug}`;
    const children = categories.filter(category => category.parentId?.equals(root._id)).flatMap(child => {
      const count = countsForRoot.find(item => item._id.sub?.equals(child._id))?.count ?? 0;
      return count ? [{ id: child._id, name: child.name, slug: child.slug, description: child.description,
        path: `${rootPath}/${child.slug}`, count }] : [];
    });
    return [{ id: root._id, name: root.name, slug: root.slug, description: root.description, icon: root.icon,
      path: rootPath, count: countsForRoot.reduce((sum, item) => sum + item.count, 0), children }];
  });
}

async function detail(article: Article, visibility: Visibility[]) {
  const live = article.live;
  if (!live) throw new KbError(404, 'Article not found.');
  const c = db();
  const revision = await c.revisions.findOne({ _id: live.revisionId, articleId: article._id, visibility: live.visibility });
  if (!revision) throw new KbError(404, 'Article not found.');
  const [root, subcategory, related, tags] = await Promise.all([
    c.categories.findOne({ _id: live.categoryId, active: true }),
    live.subcategoryId ? c.categories.findOne({ _id: live.subcategoryId, active: true }) : null,
    c.articles.find({ ...access(visibility), _id: { $in: revision.related } }, { projection: listingFields }).limit(12).toArray(),
    c.tags.find({ _id: { $in: revision.tags } }).project<{ name: string }>({ name: 1 }).toArray(),
  ]);
  const breadcrumb = [{ label: 'Knowledge Base', path: kbBase }];
  if (root) breadcrumb.push({ label: root.name, path: `${kbBase}/${root.slug}` });
  if (root && subcategory) breadcrumb.push({ label: subcategory.name, path: `${kbBase}/${root.slug}/${subcategory.slug}` });
  return { ...card(article), html: renderMedia(revision) + revision.sanitizedHtml,
    headings: revision.headings, breadcrumb, related: related.map(card), tags: tags.map(tag => tag.name),
    publishedAt: live.publishedAt, indexable: live.visibility === 'public' && live.indexable,
    metaTitle: revision.metaTitle || live.title, metaDescription: revision.metaDescription || live.summary };
}

async function resolve(path: string, visibility: Visibility[], query: Record<string, unknown>) {
  const parts = path.split('/').filter(Boolean);
  const c = db();
  const legacy = parts[0] === legacyBase.slice(1);
  if ((parts[0] !== kbBase.slice(1) && !legacy) || parts.length < 2 || parts.length > 4 || !parts.slice(1).every(part => segment.test(part))) {
    throw new KbError(404, 'Page not found.');
  }
  // Links from the old CRM Help Center (`/help/...`) move permanently to the website.
  if (legacy) return { kind: 'redirect' as const, path: kbBase + path.slice(legacyBase.length) };
  if (parts.length === 4) {
    const article = await c.articles.findOne({
      ...access(visibility), $or: [{ 'live.path': path }, { 'live.visibility': 'public', publicAliases: path }],
    });
    if (!article?.live) throw new KbError(404, 'Article not found.');
    if (article.live.path !== path) return { kind: 'redirect' as const, path: article.live.path };
    return { kind: 'article' as const, article: await detail(article, visibility) };
  }
  const root = await c.categories.findOne({ parentId: null, slug: parts[1], active: true });
  const sub = root && parts[2] ? await c.categories.findOne({ parentId: root._id, slug: parts[2], active: true }) : null;
  const category = parts[2] ? sub : root;
  if (!category || !root) {
    const alias = await c.categoryRedirects.findOne({ _id: path });
    const target = alias ? await c.categories.findOne({ _id: alias.targetId, active: true }) : null;
    if (target && await c.articles.findOne({ ...publicAccess, [target.parentId ? 'live.subcategoryId' : 'live.categoryId']: target._id })) {
      return { kind: 'redirect' as const, path: await categoryPath(target) };
    }
    throw new KbError(404, 'Category not found.');
  }
  const filter = { ...access(visibility), 'live.categoryId': root._id, ...(sub ? { 'live.subcategoryId': sub._id } : {}) };
  const [result, tree, indexable] = await Promise.all([
    listing(filter, query), sub ? Promise.resolve([]) : categoryTree(visibility),
    c.articles.findOne({ ...filter, ...publicAccess, 'live.indexable': true }, { projection: { _id: 1 } }),
  ]);
  const children = tree.find(item => item.id.equals(category._id))?.children ?? [];
  if (!result.total) throw new KbError(404, 'Category not found.');
  return { kind: 'category' as const, category: {
    name: category.name, description: category.description, path, children, indexable: !!indexable,
    metaTitle: category.metaTitle || category.name, metaDescription: category.metaDescription || category.description,
    parent: sub ? { name: root.name, path: `${kbBase}/${root.slug}` } : null,
  }, ...result };
}

reader.get('/categories', kbHandler(async (req, res) => {
  res.json({ items: await categoryTree(audience(req)) });
}));
reader.get('/answers', kbHandler(async (req, res) => {
  res.json(await questionAnswers(audience(req), req.query));
}));
reader.get('/suggest', kbHandler(async (req, res) => {
  res.json(await questionSuggestions(audience(req), req.query));
}));
reader.get('/search', kbHandler(async (req, res) => {
  res.json(await listing(access(audience(req)), req.query, plain(req.query.q, 160, 'q')));
}));
reader.get('/resolve', kbHandler(async (req, res) => {
  res.json(await resolve(plain(req.query.path, 500, 'path'), audience(req), req.query));
}));
reader.get('/articles/:id', kbHandler(async (req, res) => {
  const article = await db().articles.findOne({ _id: objectId(req.params.id), ...access(audience(req)) });
  if (!article) throw new KbError(404, 'Article not found.');
  res.json(await detail(article, audience(req)));
}));

const esc = escapeHtml;
const link = (path: string, label: string) => `<a href="${esc(path)}">${esc(label)}</a>`;
type Card = ReturnType<typeof card>;
function cards(items: Card[]) {
  return items.length ? `<ul class="cards">${items.map(item => `<li>${link(item.path, item.title)}<p>${esc(item.summary)}</p></li>`).join('')}</ul>`
    : '<p>No articles found.</p>';
}
function answerResults(result: Awaited<ReturnType<typeof questionAnswers>>) {
  const answers = result.answers.map(answer => `<section class="answer"><h2>${esc(answer.title)}</h2>
    <div class="answer-body">${answer.html}</div>${answer.truncated ? '<p>Continue reading in the full article.</p>' : ''}
    <p>From ${esc(answer.articleTitle)} · ${link(answer.path + (answer.anchor ? '#' + answer.anchor : ''), 'View full article')}</p></section>`).join('');
  const choices = result.suggestions.length ? `<ul class="cards">${result.suggestions.map(choice => {
    const params = new URLSearchParams({ q: result.query, article: choice.articleId, section: choice.sectionId });
    return `<li>${link(`${kbBase}/search?` + params, choice.title)}<p>${esc(choice.articleTitle)}</p></li>`;
  }).join('')}</ul>` : '';
  return `${result.message ? `<p role="status">${esc(result.message)}</p>` : ''}${answers}${choices}`;
}

function searchForm(value = '') {
  return `<form action="${kbBase}/search" role="search"><label for="kb-q">Search help articles</label><div class="search"><input id="kb-q" name="q" maxlength="160" value="${esc(value)}" type="search" placeholder="Search by topic or keyword"><button>Search</button></div></form>`;
}
function pagination(path: string, query: string, result: { page: number; limit: number; total: number }) {
  const { page, limit: size, total } = result;
  const url = (p: number) => `${path}?${new URLSearchParams({ ...(query ? { q: query } : {}), page: String(p) })}`;
  return total > size ? `<nav aria-label="Pagination">${page > 1 ? link(url(page - 1), 'Previous') : ''}
    <span>Page ${page} of ${Math.ceil(total / size)}</span>${page * size < total ? link(url(page + 1), 'Next') : ''}</nav>` : '';
}
function breadcrumbs(items: { path: string; label: string }[]) {
  return `<nav aria-label="Breadcrumb">${items.map(item => link(item.path, item.label)).join('<span aria-hidden="true">/</span>')}</nav>`;
}

function htmlPage(res: Response, options: { title: string; body: string; path?: string; description?: string;
  indexable?: boolean; structured?: unknown; status?: number }) {
  const { title, body, status = 200, description = '', indexable = false, structured, path } = options;
  const site = getSiteUrl();
  const canonical = path ? site + path : '';
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'self'; img-src 'self' data:; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if (!indexable) res.set('X-Robots-Tag', 'noindex, follow');
  res.status(status).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} | Cubigent Knowledge Base</title>
<meta name="description" content="${esc(description)}"><meta name="robots" content="${indexable ? 'index, follow' : 'noindex, follow'}">
${canonical ? `<link rel="canonical" href="${esc(canonical)}"><meta property="og:url" content="${esc(canonical)}">` : ''}
<meta property="og:type" content="${structured ? 'article' : 'website'}"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}">
${structured ? `<script type="application/ld+json">${jsonForScript(structured)}</script>` : ''}<link rel="stylesheet" href="${kbBase}/assets/help.css">
</head><body><header><a href="${esc(site)}/" class="brand">Cubigent</a><nav aria-label="Knowledge Base navigation"><a href="${kbBase}">Knowledge Base</a><a href="${esc(site)}/contact">Contact</a></nav></header>
<main id="help-content">${body}</main><footer><a href="${esc(site)}/contact">Get support</a></footer></body></html>`);
}

const pageCss = `*{box-sizing:border-box}body{margin:0;font:1rem/1.65 system-ui,sans-serif;color:#191629;background:#f8f7fc}header,footer{padding:1rem max(1rem,calc((100% - 72rem)/2));display:flex;justify-content:space-between;gap:1rem;background:white;border-bottom:1px solid #e5def5}header nav,main nav{display:flex;flex-wrap:wrap;align-items:center;gap:.85rem}.brand{font-size:1.25rem;font-weight:850}main{max-width:72rem;margin:auto;padding:clamp(1rem,5vw,4rem);min-height:75vh}h1,h2,h3{line-height:1.2}h1{font-size:clamp(2rem,5vw,3.3rem);margin:.6em 0 .3em}a{color:#5125ba;text-underline-offset:.18em}a:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid #7654d4;outline-offset:3px}.search{display:flex;gap:.5rem;max-width:42rem}label{display:block;margin:.5rem 0}input,button{padding:.8rem;border:1px solid #c2b8d7;border-radius:.55rem;font:inherit}input{width:100%;min-width:0}button{background:#5125ba;color:white;cursor:pointer}.cards{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr));gap:1rem}.cards li,article,aside,.answer{background:white;padding:1.3rem;border:1px solid #e5def5;border-radius:.8rem;overflow-wrap:anywhere}.cards a{font-weight:700}.cards p{margin:.4rem 0}.article-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(12rem,24%);gap:1rem}.article-grid aside{align-self:start}.article-grid aside ul{padding-inline-start:1.1rem}.answer{margin:1rem 0}.answer-body{overflow-wrap:anywhere}.answer-body table{display:block;overflow:auto}.answer-body td,.answer-body th{padding:.4rem}article img{max-width:100%;height:auto}iframe{width:100%;aspect-ratio:16/9;border:0}figure{margin-inline:0}pre,table{display:block;max-width:100%;overflow:auto}pre,blockquote{padding:1rem;background:#f4efff}td,th{border:1px solid #ddd;padding:.4rem}footer{border-top:1px solid #e5def5;justify-content:flex-start}@media(max-width:700px){.article-grid{grid-template-columns:1fr}.article-grid aside{grid-row:1}header{flex-wrap:wrap}}`;

knowledgeBasePages.get(`${kbBase}/assets/help.css`, (_req, res) => { res.type('css').set('Cache-Control', 'public, max-age=3600').send(pageCss); });
// Old CRM Help Center addresses: permanent redirect to the website's Knowledge Base.
knowledgeBasePages.get(/^\/help(?:\/.*)?$/, (req, res) => {
  const rest = req.path.slice(legacyBase.length).replace(/\/+$/, '');
  if (rest.startsWith('/assets/')) { res.status(404).end(); return; }
  res.redirect(301, getSiteUrl() + kbBase + rest + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''));
});
knowledgeBasePages.get(/^\/knowledge-base(?:\/.*)?$/, preventCaching, limit, async (req, res) => {
  const path = req.path.replace(/\/+$/, '') || kbBase;
  try {
    await prepareKb();
    if (path !== req.path) { res.redirect(301, path + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '')); return; }
    if (path === kbBase) {
      const [categories, latest] = await Promise.all([categoryTree(['public']), listing(publicAccess, { limit: 6 })]);
      htmlPage(res, { title: 'Knowledge Base', path, indexable: true, description: 'Browse Cubigent help articles and product guides.',
        body: `<h1>How can we help?</h1>${searchForm()}<h2>Browse by topic</h2>
${cards(categories.map(item => ({ ...item, title: item.name, summary: item.description || `${item.count} articles`, updatedAt: new Date(), visibility: 'public' })))}
${latest.total ? `<h2>Recently updated</h2>${cards(latest.items)}` : ''}` });
      return;
    }
    if (path === `${kbBase}/search`) {
      const q = plain(req.query.q, 160, 'q');
      const result = await questionAnswers(['public'], req.query);
      htmlPage(res, { title: 'Search help', body: `<h1>Search help</h1>${searchForm(q)}
        ${answerResults(result)}${pagination(path, q, result)}` });
      return;
    }
    const result = await resolve(path, ['public'], req.query);
    if (result.kind === 'redirect') { res.redirect(301, result.path); return; }
    if (result.kind === 'category') {
      const category = result.category;
      const crumb = [{ path: kbBase, label: 'Knowledge Base' }];
      if (category.parent) crumb.push({ path: category.parent.path, label: category.parent.name });
      htmlPage(res, { title: category.metaTitle, path: result.page > 1 ? `${path}?page=${result.page}` : path,
        description: category.metaDescription, indexable: category.indexable && result.page === 1,
        body: `${breadcrumbs(crumb)}<h1>${esc(category.name)}</h1><p>${esc(category.description)}</p>${searchForm()}
          ${category.children.length ? `<h2>Subcategories</h2><ul>${category.children.map(child => `<li>${link(child.path, child.name)}</li>`).join('')}</ul>` : ''}
          <h2>Articles</h2>${cards(result.items)}${pagination(path, '', result)}` });
      return;
    }
    const article = result.article;
    const allCrumbs = [...article.breadcrumb, { label: article.title, path: article.path }];
    const structured = { '@context': 'https://schema.org', '@graph': [
      { '@type': 'Article', headline: article.title, description: article.summary,
        mainEntityOfPage: getSiteUrl() + path, datePublished: article.publishedAt, dateModified: article.updatedAt,
        publisher: { '@type': 'Organization', name: 'Cubigent' } },
      { '@type': 'BreadcrumbList', itemListElement: allCrumbs.map((item, index) => ({
        '@type': 'ListItem', position: index + 1, name: item.label, item: getSiteUrl() + item.path,
      })) },
    ] };
    htmlPage(res, { title: article.metaTitle, path, description: article.metaDescription, indexable: article.indexable, structured,
      body: `${breadcrumbs(article.breadcrumb)}<h1>${esc(article.title)}</h1><p>${esc(article.summary)}</p>
<p>Updated <time datetime="${article.updatedAt.toISOString()}">${article.updatedAt.toISOString().slice(0, 10)}</time></p>
<div class="article-grid"><article>${article.html}</article>${article.headings.length ? `<aside><strong>On this page</strong><ul>
${article.headings.map(heading => `<li>${link('#' + heading.id, heading.text)}</li>`).join('')}</ul></aside>` : ''}</div>
${article.related.length ? `<h2>Related articles</h2>${cards(article.related)}` : ''}<p>${link(`${getSiteUrl()}/contact`, 'Contact support')}</p>` });
  } catch (error) {
    const status = error instanceof KbError ? error.status : 503;
    if (!(error instanceof KbError)) console.error('[knowledge-base-page]', error);
    htmlPage(res, { title: status === 404 ? 'Page not found' : 'Knowledge Base unavailable', status,
      body: `<h1>${status === 404 ? 'Page not found' : 'Unable to load this page'}</h1><p>${link(kbBase, 'Return to the Knowledge Base')}</p>` });
  }
});

const xmlHead = '<?xml version="1.0" encoding="UTF-8"?>';
const xmlNamespace = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
knowledgeBasePages.get(/^\/sitemap-knowledge-base(?:-(\d+))?\.xml$/, preventCaching, kbHandler(async (req, res) => {
  const page = req.params[0] === undefined ? 1 : Number(req.params[0]);
  if (req.params[0] !== undefined && page === 1) { res.redirect(301, '/sitemap-knowledge-base.xml'); return; }
  if (!Number.isSafeInteger(page) || page < 1 || page > 100_000) throw new KbError(404, 'Sitemap not found.');
  const c = db();
  const items = await c.articles.find(sitemapFilter, { projection: { 'live.path': 1, 'live.lastmod': 1 } })
    .sort({ _id: 1 }).skip((page - 1) * sitemapChunk).limit(sitemapChunk).toArray();
  if (!items.length && page !== 1) throw new KbError(404, 'Sitemap not found.');
  const entries = items.flatMap(item => item.live ? [{ path: item.live.path, lastmod: item.live.lastmod }] : []);
  const categoryLastmods = page === 1 ? await c.articles.aggregate<{ _id: { root: Category['_id']; sub: Category['_id'] | null }; lastmod: Date }>([
    { $match: sitemapFilter }, { $group: { _id: { root: '$live.categoryId', sub: '$live.subcategoryId' }, lastmod: { $max: '$live.lastmod' } } },
  ]).toArray() : [];
  const ids = new Map<string, Date>();
  for (const row of categoryLastmods) {
    for (const id of [row._id.root, row._id.sub]) {
      if (id && (!ids.has(String(id)) || ids.get(String(id))! < row.lastmod)) ids.set(String(id), row.lastmod);
    }
  }
  const categoryDocs = await c.categories.find({ _id: { $in: [...ids.keys()].map(id => objectId(id)) }, active: true }).toArray();
  const categories = new Map(categoryDocs.map(category => [String(category._id), category]));
  for (const [id, lastmod] of ids) {
    if (entries.length >= 49_999) break;
    const category = categories.get(id);
    const root = category?.parentId ? categories.get(String(category.parentId)) : null;
    if (category && (!category.parentId || root)) {
      entries.push({ path: root ? `${kbBase}/${root.slug}/${category.slug}` : `${kbBase}/${category.slug}`, lastmod });
    }
  }
  const origin = getSiteUrl();
  const index = page === 1 ? `<url><loc>${esc(origin)}${kbBase}</loc></url>` : '';
  res.type('application/xml').send(`${xmlHead}<urlset ${xmlNamespace}>${index}${entries.map(entry =>
    `<url><loc>${esc(origin + entry.path)}</loc><lastmod>${entry.lastmod.toISOString()}</lastmod></url>`).join('')}</urlset>`);
}));

export default reader;
