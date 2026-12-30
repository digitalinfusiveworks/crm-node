import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import helmet from 'helmet';
import BlogPost from '../src/models/BlogPost';
import BlogSlugRedirect from '../src/models/BlogSlugRedirect';
import BlogPostRevision from '../src/models/BlogPostRevision';
import { buildSeoHead, injectSeo, escapeHtml, absoluteUrl } from '../src/services/blogSeo';
import { slugTakenByRedirect, recordSlugChange, clearRedirectsFor, resolveRedirectSlug } from '../src/services/blogSlug';
import blogSeoRouter, { __resetShellCache } from '../src/routes/blogSeo';
import { publicGetPost, adminUpdatePost, adminDeletePost } from '../src/controllers/blog';

const CTX = { siteUrl: 'https://site.test', siteName: 'Cubigent' };
const SHELL =
  '<!doctype html><html><head><meta charset="UTF-8" /><title>Crm || Cubigent</title>' +
  '<meta name="description" content="generic" /><meta property="og:title" content="generic" />' +
  '<link rel="canonical" href="https://site.test/" /></head>' +
  '<body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>';

const basePost = {
  slug: 'how-to-choose-a-crm', title: 'How to Choose a CRM', subtitle: 'sub', excerpt: 'An excerpt.',
  coverImage: { url: 'https://cdn.test/cover.jpg', alt: 'A cover' },
  author: { name: 'Dana Frost' }, category: { name: 'CRM Strategy' }, tags: ['crm', 'sales'],
  seo: { title: 'Choose a CRM: Guide', description: 'Learn how to choose a CRM.' },
  publishedAt: new Date('2026-10-21T10:00:00Z'), updatedAt: new Date('2026-10-22T10:00:00Z'),
};

// ───────────────────────────── pure SEO builder ─────────────────────────────
describe('buildSeoHead / injectSeo', () => {
  test('emits title, description, canonical, OG, Twitter and JSON-LD for the post', () => {
    const h = buildSeoHead(basePost, CTX);
    assert.equal(h.canonical, 'https://site.test/blog/how-to-choose-a-crm');
    for (const needle of [
      '<title>Choose a CRM: Guide</title>',
      '<meta name="description" content="Learn how to choose a CRM." />',
      '<link rel="canonical" href="https://site.test/blog/how-to-choose-a-crm" />',
      'property="og:type" content="article"', 'property="og:title" content="Choose a CRM: Guide"',
      'property="og:image" content="https://cdn.test/cover.jpg"',
      'name="twitter:card" content="summary_large_image"',
      'property="article:published_time" content="2026-10-21T10:00:00.000Z"',
      'property="article:tag" content="crm"',
    ]) assert.ok(h.html.includes(needle), `missing: ${needle}`);
    const ld = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(h.html)![1]);
    assert.equal(ld['@type'], 'BlogPosting');
    assert.equal(ld.author.name, 'Dana Frost');
    assert.equal(ld.datePublished, '2026-10-21T10:00:00.000Z');
  });

  test('falls back to post title / excerpt when SEO fields are empty, and to a plain card with no image', () => {
    const h = buildSeoHead({ ...basePost, seo: {}, coverImage: null }, CTX);
    assert.equal(h.title, 'How to Choose a CRM');
    assert.equal(h.description, 'An excerpt.');
    assert.ok(h.html.includes('name="twitter:card" content="summary"'));
    assert.ok(!h.html.includes('og:image'));
  });

  test('escapes hostile text so it cannot break out of attributes or the JSON-LD script', () => {
    const evil = '"><script>alert(1)</script></script><img src=x onerror=alert(1)>';
    const h = buildSeoHead({ ...basePost, title: evil, seo: { title: evil, description: evil }, author: { name: evil }, tags: [evil] }, CTX);
    assert.ok(!/<script>alert/.test(h.html), 'raw <script> leaked');
    assert.ok(!/<img src=x/.test(h.html), 'raw <img> leaked');
    // exactly one script element (the JSON-LD one) must exist
    assert.equal((h.html.match(/<script/g) || []).length, 1);
    assert.equal((h.html.match(/<\/script>/g) || []).length, 1);
    const ld = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(h.html)![1]);
    assert.ok(String(ld.author.name).includes('<script>alert(1)'), 'data must round-trip unchanged inside JSON');
  });

  test('only http(s) or site-relative images are accepted', () => {
    assert.equal(absoluteUrl('javascript:alert(1)', 'https://site.test'), '');
    assert.equal(absoluteUrl('data:text/html,hi', 'https://site.test'), '');
    assert.equal(absoluteUrl('cover.jpg', 'https://site.test'), '');
    assert.equal(absoluteUrl('/img/c.png', 'https://site.test'), 'https://site.test/img/c.png');
    assert.equal(absoluteUrl('//cdn.test/c.png', 'https://site.test'), 'https://cdn.test/c.png');
    const h = buildSeoHead({ ...basePost, coverImage: { url: 'javascript:alert(1)' } }, CTX);
    assert.ok(!h.html.includes('javascript:'));
  });

  test('injectSeo replaces generic tags (no duplicates) and keeps the app mount point and scripts', () => {
    const out = injectSeo(SHELL, buildSeoHead(basePost, CTX));
    assert.equal((out.match(/<title>/g) || []).length, 1);
    assert.equal((out.match(/rel="canonical"/g) || []).length, 1);
    assert.equal((out.match(/name="description"/g) || []).length, 1);
    assert.equal((out.match(/property="og:title"/g) || []).length, 1);
    assert.ok(!out.includes('Crm || Cubigent') && !out.includes('content="generic"'));
    assert.ok(out.includes('<div id="root"></div>') && out.includes('src="/src/main.jsx"'));
    assert.ok(out.indexOf('<title>') < out.indexOf('</head>'));
  });

  test('"$&" and "$1" in a title are not treated as regex replacement patterns', () => {
    const out = injectSeo(SHELL, buildSeoHead({ ...basePost, title: 'Save $& with $1 plans', seo: {} }, CTX));
    assert.ok(out.includes('<title>Save $&amp; with $1 plans</title>'));
  });

  test('refuses a page that has no </head>', () => {
    assert.throws(() => injectSeo('<html><body></body></html>', buildSeoHead(basePost, CTX)));
  });

  test('escapeHtml covers the five special characters', () => {
    assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});

// ───────────────────── stubs for models (no database needed) ─────────────────────
type AnyFn = (...a: any[]) => any;
const orig: Record<string, AnyFn> = {};
const store = { posts: [] as any[], redirects: [] as any[], calls: [] as any[] };
const q = (result: any) => { const c: any = { select: () => c, populate: () => c, lean: async () => result, then: (r: AnyFn) => r(result) }; return c; };

before(() => {
  for (const [k, m] of Object.entries({
    'BlogPost.findOne': BlogPost, 'BlogPost.findById': BlogPost, 'BlogPost.exists': BlogPost, 'BlogPost.find': BlogPost,
    'BlogSlugRedirect.findOne': BlogSlugRedirect, 'BlogSlugRedirect.exists': BlogSlugRedirect,
    'BlogSlugRedirect.updateOne': BlogSlugRedirect, 'BlogSlugRedirect.deleteOne': BlogSlugRedirect, 'BlogSlugRedirect.deleteMany': BlogSlugRedirect,
    'BlogPostRevision.create': BlogPostRevision,
  } as Record<string, any>)) orig[k] = (m as any)[k.split('.')[1]];

  (BlogPost as any).findOne = (f: any) => {
    if (f.slug !== undefined) return q(store.posts.find((p) => p.slug === f.slug && p.status === f.status) || null);
    if (f._id !== undefined) return q(store.posts.find((p) => String(p._id) === String(f._id) && p.status === f.status) || null);
    return q(null);
  };
  (BlogPost as any).exists = async (f: any) => {
    const hit = store.posts.find((p) => p.slug === f.slug && (!f._id || String(p._id) !== String(f._id.$ne)));
    return hit ? { _id: hit._id } : null;
  };
  (BlogPost as any).find = () => q([]);
  (BlogPost as any).findById = (id: any) => { const d = store.posts.find((p) => String(p._id) === String(id)) || null; const c: any = q(d); return c; };
  (BlogSlugRedirect as any).findOne = (f: any) => q(store.redirects.find((r) => r.slug === f.slug) || null);
  (BlogSlugRedirect as any).exists = async (f: any) => {
    const hit = store.redirects.find((r) => r.slug === f.slug && (!f.post || String(r.post) !== String(f.post.$ne)));
    return hit ? { _id: 'r' } : null;
  };
  (BlogSlugRedirect as any).updateOne = async (...a: any[]) => { store.calls.push(['updateOne', ...a]); };
  (BlogSlugRedirect as any).deleteOne = async (...a: any[]) => { store.calls.push(['deleteOne', ...a]); };
  (BlogSlugRedirect as any).deleteMany = async (...a: any[]) => { store.calls.push(['deleteMany', ...a]); };
  (BlogPostRevision as any).create = async () => ({});
});
after(() => {
  for (const [k, fn] of Object.entries(orig)) {
    const [m, name] = k.split('.');
    ((m === 'BlogPost' ? BlogPost : m === 'BlogSlugRedirect' ? BlogSlugRedirect : BlogPostRevision) as any)[name] = fn;
  }
});
beforeEach(() => { store.posts = []; store.redirects = []; store.calls = []; });

// ───────────────────────────── slug service ─────────────────────────────
describe('blogSlug service', () => {
  test('a redirect slug is "taken" for other posts but not for its own post', async () => {
    store.redirects = [{ slug: 'old-url', post: 'P1' }];
    assert.equal(await slugTakenByRedirect('old-url', 'P2'), true);
    assert.equal(await slugTakenByRedirect('old-url', 'P1'), false);
    assert.equal(await slugTakenByRedirect('fresh-url', 'P2'), false);
  });

  test('recordSlugChange remembers the old slug only if it was ever public', async () => {
    await recordSlugChange({ oldSlug: 'a', newSlug: 'b', postId: 'P1', wasEverPublic: true });
    assert.ok(store.calls.some((c) => c[0] === 'updateOne' && c[1].slug === 'a' && c[2].$set.post === 'P1' && c[3].upsert));
    store.calls = [];
    await recordSlugChange({ oldSlug: 'a', newSlug: 'b', postId: 'P1', wasEverPublic: false });
    assert.ok(!store.calls.some((c) => c[0] === 'updateOne'));
  });

  test('moving back to an old slug drops that redirect; same slug does nothing', async () => {
    await recordSlugChange({ oldSlug: 'b', newSlug: 'a', postId: 'P1', wasEverPublic: true });
    assert.ok(store.calls.some((c) => c[0] === 'deleteOne' && c[1].slug === 'a' && c[1].post === 'P1'));
    store.calls = [];
    await recordSlugChange({ oldSlug: 'a', newSlug: 'a', postId: 'P1', wasEverPublic: true });
    assert.equal(store.calls.length, 0);
  });

  test('resolveRedirectSlug returns the CURRENT slug of a published post; no chains, no loops, no unpublished', async () => {
    store.posts = [{ _id: 'P1', slug: 'c', status: 'published' }, { _id: 'P2', slug: 'draft-now', status: 'draft' }];
    store.redirects = [{ slug: 'a', post: 'P1' }, { slug: 'b', post: 'P1' }, { slug: 'x', post: 'P2' }, { slug: 'c', post: 'P1' }];
    assert.equal(await resolveRedirectSlug('a'), 'c');
    assert.equal(await resolveRedirectSlug('b'), 'c');
    assert.equal(await resolveRedirectSlug('x'), null);   // post no longer published
    assert.equal(await resolveRedirectSlug('c'), null);   // would redirect to itself
    assert.equal(await resolveRedirectSlug('nope'), null);
  });
});

// ───────────────────────────── controller wiring ─────────────────────────────
function fakeRes() {
  const out: { status?: number; body?: any } = {};
  const res: any = { status(c: number) { out.status = c; return res; }, json(b: any) { out.body = b; return res; }, set() { return res; } }; // set(): the controller adds a Cache-Control header, as real Express responses allow
  return { res, out };
}

describe('publicGetPost (API used by the React app)', () => {
  test('old slug -> { redirectTo }', async () => {
    store.posts = [{ _id: 'P1', slug: 'new-slug', status: 'published' }];
    store.redirects = [{ slug: 'old-slug', post: 'P1' }];
    const { res, out } = fakeRes();
    await publicGetPost({ params: { slug: 'old-slug' } } as any, res);
    assert.deepEqual(out.body, { redirectTo: 'new-slug' });
  });
  test('unknown slug -> 404', async () => {
    const { res, out } = fakeRes();
    await publicGetPost({ params: { slug: 'nothing' } } as any, res);
    assert.equal(out.status, 404);
  });
});

function livePost(over: any = {}) {
  const doc: any = {
    _id: 'P1', title: 'T', slug: 'old-slug', status: 'published', content: '', tags: [], seo: {}, author: { _id: 'A1', name: 'A' }, // populate() returns an object, like the real DB
    publishedAt: new Date('2026-01-01'), save: async () => {}, ...over,
  };
  return doc;
}
const adminReq = (body: any) => ({ userId: 'SA1', params: { id: '507f1f77bcf86cd799439011' }, body } as any);

describe('adminUpdatePost records redirects', () => {
  test('renaming a PUBLISHED post saves the old URL as a redirect', async () => {
    store.posts = [livePost()];
    store.posts[0]._id = '507f1f77bcf86cd799439011';
    const { res, out } = fakeRes();
    await adminUpdatePost(adminReq({ slug: 'new-slug' }), res);
    assert.equal(store.posts[0].slug, 'new-slug');
    assert.ok(store.calls.some((c) => c[0] === 'updateOne' && c[1].slug === 'old-slug'), 'redirect not recorded');
    assert.notEqual(out.status, 500);
  });

  test('renaming a post that was NEVER published does not create a redirect', async () => {
    store.posts = [livePost({ _id: '507f1f77bcf86cd799439011', status: 'draft', publishedAt: undefined })];
    const { res } = fakeRes();
    await adminUpdatePost(adminReq({ slug: 'new-slug' }), res);
    assert.ok(!store.calls.some((c) => c[0] === 'updateOne'));
  });

  test('saving without changing the slug records nothing', async () => {
    store.posts = [livePost({ _id: '507f1f77bcf86cd799439011' })];
    const { res } = fakeRes();
    await adminUpdatePost(adminReq({ title: 'New title', slug: 'old-slug' }), res);
    assert.equal(store.calls.length, 0);
  });

  test('a new slug that equals another post\'s old URL is bumped to -2 (no hijacking)', async () => {
    store.posts = [livePost({ _id: '507f1f77bcf86cd799439011' })];
    store.redirects = [{ slug: 'taken-old-url', post: 'OTHER' }];
    const { res } = fakeRes();
    await adminUpdatePost(adminReq({ slug: 'taken-old-url' }), res);
    assert.equal(store.posts[0].slug, 'taken-old-url-2');
  });
});

describe('adminDeletePost clears redirects', () => {
  test('deleting a post removes its redirects', async () => {
    (BlogPost as any).findByIdAndDelete = async () => ({ _id: 'P1' });
    const { res } = fakeRes();
    await adminDeletePost(adminReq({}), res);
    assert.ok(store.calls.some((c) => c[0] === 'deleteMany' && c[1].post === 'P1'));
  });
});

// ───────────────────────────── the real route over HTTP ─────────────────────────────
describe('GET /blog/:slug (real express app with helmet, stubbed DB and frontend shell)', () => {
  let server: ReturnType<typeof app.listen>; let base = '';
  const app = express();
  app.use(helmet());                // same as the real app: adds a strict CSP to every response
  app.use('/', blogSeoRouter);
  const realFetch = globalThis.fetch;
  let shellMode: 'ok' | 'fail' = 'ok'; let shellFetches = 0; let lastShellHeaders: any = null;

  before(async () => {
    process.env.SITE_URL = 'https://site.test'; process.env.SITE_NAME = 'Cubigent';
    process.env.FRONTEND_SHELL_URL = 'https://site.test/';
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
      shellFetches += 1; lastShellHeaders = init?.headers;
      if (shellMode === 'fail') return new Response('down', { status: 500 });
      return new Response(SHELL, { status: 200, headers: { 'content-type': 'text/html' } });
    }) as any;
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => { globalThis.fetch = realFetch; server.close(); });
  beforeEach(() => { __resetShellCache(); shellMode = 'ok'; shellFetches = 0; });

  const get = (p: string, headers: any = {}) => fetch(base + p, { redirect: 'manual', headers });

  test('published post: 200, its own tags in <head>, app still mounts, helmet CSP removed', async () => {
    store.posts = [{ _id: 'P1', ...basePost, status: 'published' }];
    const r = await get('/blog/how-to-choose-a-crm');
    const html = await r.text();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /text\/html/);
    assert.equal(r.headers.get('content-security-policy'), null, 'CSP must be dropped on this page');
    assert.ok(r.headers.get('x-content-type-options'), 'other helmet headers must remain');
    assert.ok(html.includes('<title>Choose a CRM: Guide</title>'));
    assert.ok(html.includes('og:title') && html.includes('application/ld+json'));
    // The post's own heading is in the raw HTML (crawlers must not get the shell's page), and the app still mounts.
    assert.ok(html.includes('<div id="root"><main><article><h1>How to Choose a CRM</h1>') && html.includes('/src/main.jsx'));
    assert.ok(!html.includes('Crm || Cubigent'));
  });

  test('renamed post: old URL answers with a real 301 to the new URL', async () => {
    store.posts = [{ _id: 'P1', ...basePost, slug: 'new-slug', status: 'published' }];
    store.redirects = [{ slug: 'old-slug', post: 'P1' }];
    const r = await get('/blog/old-slug?utm_source=x');
    assert.equal(r.status, 301);
    assert.equal(r.headers.get('location'), '/blog/new-slug?utm_source=x');
  });

  test('unknown slug: 404 with the plain app page (app shows its own not-found)', async () => {
    const r = await get('/blog/does-not-exist');
    assert.equal(r.status, 404);
    assert.ok((await r.text()).includes('<div id="root"></div>'));
  });

  test('unpublished (draft) posts are never exposed', async () => {
    store.posts = [{ _id: 'P1', ...basePost, status: 'draft' }];
    const r = await get('/blog/how-to-choose-a-crm');
    assert.equal(r.status, 404);
  });

  test('weird slugs are rejected as 404 without touching the database', async () => {
    const r = await get('/blog/%3Cscript%3E');
    assert.equal(r.status, 404);
    assert.ok(!(await r.text()).includes('<script>alert'));
  });

  test('loop guard: a request carrying the shell-fetch header is refused', async () => {
    const r = await get('/blog/how-to-choose-a-crm', { 'x-blog-seo-shell': '1' });
    assert.equal(r.status, 404);
    assert.equal(shellFetches, 0);
  });

  test('the frontend page is downloaded once and cached across requests, and the fetch is marked', async () => {
    store.posts = [{ _id: 'P1', ...basePost, status: 'published' }];
    await get('/blog/how-to-choose-a-crm'); await get('/blog/how-to-choose-a-crm');
    assert.equal(shellFetches, 1);
    assert.equal(lastShellHeaders['x-blog-seo-shell'], '1');
  });

  test('frontend page unreachable and nothing cached -> 502, not a crash', async () => {
    shellMode = 'fail';
    const r = await get('/blog/how-to-choose-a-crm');
    assert.equal(r.status, 502);
  });

  test('frontend page unreachable but a cached copy exists -> still served', async () => {
    store.posts = [{ _id: 'P1', ...basePost, status: 'published' }];
    process.env.BLOG_SHELL_TTL_MS = '1';
    await get('/blog/how-to-choose-a-crm');              // fills cache
    await new Promise((r) => setTimeout(r, 10));          // let it expire
    shellMode = 'fail';
    const r = await get('/blog/how-to-choose-a-crm');
    delete process.env.BLOG_SHELL_TTL_MS;
    assert.equal(r.status, 200);
    assert.ok((await r.text()).includes('<title>Choose a CRM: Guide</title>'));
  });
});
