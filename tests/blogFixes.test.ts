import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import BlogPost from '../src/models/BlogPost';
import BlogCategory from '../src/models/BlogCategory';
import BlogPostRevision from '../src/models/BlogPostRevision';
import BlogSlugRedirect from '../src/models/BlogSlugRedirect';
import {
  isReservedSlug, escapeRegex, cleanQueryString, clampInt, parseScheduledAt, buildRelatedFilter,
} from '../src/services/blogRules';
import {
  adminListPosts, adminCreatePost, adminUpdatePost, adminSetStatus, publicListPosts, publicGetPost,
} from '../src/controllers/blog';
import { publicListCategories } from '../src/controllers/blogCategory';
import { resolvePublicAvatarUrl, __clearPublicAvatarCache } from '../src/controllers/blogAuthor';

// Real module objects (not copies), so the controllers see the stubs we assign.
const scanner = require('../src/services/internalLinkScanner');
const s3 = require('../src/services/s3Service');

const VALID_ID = '507f1f77bcf86cd799439011';
const AUTHOR_ID = '507f1f77bcf86cd799439012';
const FUTURE = () => new Date(Date.now() + 24 * 3600 * 1000);
const PAST = () => new Date(Date.now() - 24 * 3600 * 1000);

// ───────────────────────────── pure rules ─────────────────────────────
describe('blogRules', () => {
  test('escapeRegex makes user text literal', () => {
    const pattern = escapeRegex('a.b(c)+');
    assert.ok(new RegExp(pattern).test('a.b(c)+'));
    assert.ok(!new RegExp(pattern).test('aXb(c)+'));
    assert.equal(escapeRegex('(a+)+$'), '\\(a\\+\\)\\+\\$');
  });

  test('cleanQueryString accepts text only, trims and caps it', () => {
    assert.equal(cleanQueryString('  crm  '), 'crm');
    assert.equal(cleanQueryString(['a', 'b']), undefined);
    assert.equal(cleanQueryString({ $ne: 1 }), undefined);
    assert.equal(cleanQueryString('   '), undefined);
    assert.equal(cleanQueryString('x'.repeat(500))!.length, 100);
  });

  test('clampInt never returns NaN and respects bounds', () => {
    assert.equal(clampInt('abc', 1, 1, 100), 1);
    assert.equal(clampInt(undefined, 20, 1, 100), 20);
    assert.equal(clampInt('9999', 20, 1, 100), 100);
    assert.equal(clampInt('-5', 1, 1, 100), 1);
    assert.equal(clampInt('7', 1, 1, 100), 7);
  });

  test('parseScheduledAt: required, valid and in the future', () => {
    const now = new Date('2026-10-21T12:00:00Z');
    assert.equal(parseScheduledAt(undefined, now).ok, false);
    assert.equal(parseScheduledAt('', now).ok, false);
    assert.equal(parseScheduledAt('not a date', now).ok, false);
    assert.equal(parseScheduledAt({ a: 1 }, now).ok, false);
    assert.equal(parseScheduledAt('2026-10-21T11:59:00Z', now).ok, false); // past
    assert.equal(parseScheduledAt('2026-10-21T12:00:00Z', now).ok, false); // exactly now
    const ok = parseScheduledAt('2026-10-22T09:00:00Z', now);
    assert.ok(ok.ok && ok.date.toISOString() === '2026-10-22T09:00:00.000Z');
  });

  test('buildRelatedFilter never produces a clause that matches every uncategorised post', () => {
    assert.equal(buildRelatedFilter({ _id: 'P', category: undefined, tags: [] }), null);
    assert.equal(buildRelatedFilter({ _id: 'P', tags: null }), null);
    const onlyCat = buildRelatedFilter({ _id: 'P', category: { _id: 'C1', name: 'x' }, tags: [] })!;
    assert.deepEqual(onlyCat.$or, [{ category: 'C1' }]);
    const onlyTags = buildRelatedFilter({ _id: 'P', tags: ['a', ''] })!;
    assert.deepEqual(onlyTags.$or, [{ tags: { $in: ['a'] } }]);
    const both = buildRelatedFilter({ _id: 'P', category: 'C1', tags: ['a'] })!;
    assert.equal(both.$or.length, 2);
    assert.deepEqual(both._id, { $ne: 'P' });
  });

  test('reserved slugs', () => {
    assert.ok(isReservedSlug('admin') && isReservedSlug('categories'));
    assert.ok(!isReservedSlug('my-post'));
  });
});

// ───────────────────────────── stubs (no database) ─────────────────────────────
type AnyFn = (...a: any[]) => any;
const orig: Array<[any, string, AnyFn]> = [];
const stub = (obj: any, name: string, fn: AnyFn) => { orig.push([obj, name, obj[name]]); obj[name] = fn; };

const store: { posts: any[]; redirects: any[] } = { posts: [], redirects: [] };
const rec: any = {};
function resetRec() {
  Object.assign(rec, {
    updateMany: [] as any[], countFilter: null as any, finds: [] as any[], findQueue: [] as any[][], skip: null as any, limits: [] as any[],
    populates: [] as string[], created: null as any, saves: 0, scans: 0, s3: [] as any[], findThrows: null as any, categoryFindOne: 0,
  });
}

function chain(getResult: () => any) {
  const c: any = {};
  c.select = () => c;
  c.populate = (path: string) => { rec.populates.push(path); return c; };
  c.sort = () => c;
  c.limit = (n: number) => { rec.limits.push(n); return c; };
  c.skip = (n: number) => { rec.skip = n; return c; };
  c.lean = async () => getResult();
  c.then = (res: AnyFn, rej: AnyFn) => Promise.resolve().then(getResult).then(res, rej);
  return c;
}

before(() => {
  stub(BlogPost, 'countDocuments', async (f: any) => { rec.countFilter = f; return 0; });
  stub(BlogPost, 'find', (f: any) => {
    rec.finds.push(f);
    return chain(() => {
      if (rec.findThrows) throw rec.findThrows;
      return rec.findQueue.length ? rec.findQueue.shift() : [];
    });
  });
  stub(BlogPost, 'aggregate', async () => []);
  stub(BlogPost, 'updateMany', async (...a: any[]) => { rec.updateMany.push(a); return {}; });
  stub(BlogPost, 'exists', async (f: any) => {
    const hit = store.posts.find((p) => p.slug === f.slug && (!f._id || String(p._id) !== String(f._id.$ne)));
    return hit ? { _id: hit._id } : null;
  });
  stub(BlogPost, 'findOne', (f: any) => {
    if (f.slug !== undefined) return chain(() => store.posts.find((p) => p.slug === f.slug && p.status === f.status) || null);
    if (f._id !== undefined) return chain(() => store.posts.find((p) => String(p._id) === String(f._id) && p.status === f.status) || null);
    return chain(() => null);
  });
  stub(BlogPost, 'findById', (id: any) => chain(() => store.posts.find((p) => String(p._id) === String(id)) || null));
  stub(BlogPost, 'create', async (data: any) => {
    rec.created = data;
    const doc = { _id: VALID_ID, ...data, author: { _id: AUTHOR_ID, name: 'A' } };
    store.posts.push(doc);
    return doc;
  });
  stub(BlogPostRevision, 'create', async () => ({}));
  stub(BlogSlugRedirect, 'exists', async () => null);
  stub(BlogSlugRedirect, 'findOne', () => chain(() => null));
  stub(BlogSlugRedirect, 'updateOne', async () => ({}));
  stub(BlogSlugRedirect, 'deleteOne', async () => ({}));
  stub(BlogCategory, 'findOne', () => { rec.categoryFindOne += 1; return chain(() => null); });
  stub(BlogCategory, 'find', () => chain(() => []));
  stub(scanner, 'scanPost', async () => { rec.scans += 1; return { created: 0, skippedExisting: 0 }; });
  stub(s3, 'getPresignedDownloadUrl', async (opts: any) => { rec.s3.push(opts); return `https://s3.test/${opts.key}?n=${rec.s3.length}`; });
});
after(() => { for (const [obj, name, fn] of orig.reverse()) obj[name] = fn; });
beforeEach(() => { store.posts = []; store.redirects = []; resetRec(); __clearPublicAvatarCache(); });

function fakeRes() {
  const out: any = { headers: {} };
  const res: any = {
    status(c: number) { out.status = c; return res; },
    json(b: any) { out.body = b; return res; },
    set(k: string, v: string) { out.headers[k] = v; return res; },
  };
  return { res, out };
}
const adminReq = (body: any, extra: any = {}) => ({ userId: 'SA1', params: { id: VALID_ID }, body, query: {}, ...extra } as any);

function post(over: any = {}) {
  const doc: any = {
    _id: VALID_ID, title: 'T', slug: 'a-post', status: 'draft', content: '', tags: [], seo: {},
    author: { _id: AUTHOR_ID, name: 'A' },
    save: async () => { rec.saves += 1; }, ...over,
  };
  store.posts.push(doc);
  return doc;
}

// ───────────────────────────── 5. admin list ─────────────────────────────
describe('adminListPosts', () => {
  test('does not write to the database, escapes the search, and survives junk paging', async () => {
    const { res, out } = fakeRes();
    await adminListPosts(adminReq({}, { query: { search: '(a+)+$', status: ['draft'], page: 'abc', limit: '9999' } }), res);
    assert.equal(rec.updateMany.length, 0, 'the list must not run updateMany');
    assert.equal(rec.countFilter.$or[0].title.$regex, '\\(a\\+\\)\\+\\$');
    assert.equal(rec.countFilter.$or[1].tags.$regex, '\\(a\\+\\)\\+\\$');
    assert.equal(rec.countFilter.status, undefined, 'an array status is ignored');
    assert.equal(rec.skip, 0);
    assert.equal(out.body.page, 1);
    assert.equal(out.body.limit, 100);
  });

  test('an array search value is ignored instead of being trusted', async () => {
    const { res } = fakeRes();
    await adminListPosts(adminReq({}, { query: { search: ['a', 'b'] } }), res);
    assert.equal(rec.countFilter.$or, undefined);
  });

  test('bad legacy category data gives a clear message (not a mystery 500)', async () => {
    rec.findThrows = Object.assign(new Error('Cast to ObjectId failed'), { name: 'CastError' });
    const { res, out } = fakeRes();
    await adminListPosts(adminReq({}), res);
    assert.equal(out.status, 500);
    assert.match(out.body.message, /fix-blog-category-types/);
  });
});

// ───────────────────────────── 6. reserved slugs + 7. scheduling on create ─────────────────────────────
describe('adminCreatePost', () => {
  test('a post titled "Categories" or "Admin" never gets a slug that an API route would swallow', async () => {
    for (const [title, expected] of [['Categories', 'categories-2'], ['Admin', 'admin-2']]) {
      store.posts = [];
      const { res, out } = fakeRes();
      await adminCreatePost(adminReq({ title, author: AUTHOR_ID }), res);
      assert.equal(out.status, 201);
      assert.equal(rec.created.slug, expected);
    }
  });

  test('typing the reserved word as the slug is also bumped', async () => {
    const { res } = fakeRes();
    await adminCreatePost(adminReq({ title: 'Anything', slug: 'categories', author: AUTHOR_ID }), res);
    assert.equal(rec.created.slug, 'categories-2');
  });

  test('status "scheduled" needs a future date', async () => {
    for (const body of [{}, { scheduledAt: 'garbage' }, { scheduledAt: PAST().toISOString() }]) {
      resetRec();
      const { res, out } = fakeRes();
      await adminCreatePost(adminReq({ title: 'X', author: AUTHOR_ID, status: 'scheduled', ...body }), res);
      assert.equal(out.status, 400, JSON.stringify(body));
      assert.equal(rec.created, null, 'nothing is saved on a rejected request');
    }
    const when = FUTURE();
    const { res, out } = fakeRes();
    await adminCreatePost(adminReq({ title: 'X', author: AUTHOR_ID, status: 'scheduled', scheduledAt: when.toISOString() }), res);
    assert.equal(out.status, 201);
    assert.equal(rec.created.scheduledAt.getTime(), when.getTime());
  });

  test('a draft or published post never stores a scheduledAt', async () => {
    const { res } = fakeRes();
    await adminCreatePost(adminReq({ title: 'X', author: AUTHOR_ID, status: 'draft', scheduledAt: FUTURE().toISOString() }), res);
    assert.equal(rec.created.scheduledAt, undefined);
  });
});

// ───────────────────────────── 2. publishedAt + 7. scheduling on update ─────────────────────────────
describe('adminUpdatePost', () => {
  test('republishing keeps the ORIGINAL publish date', async () => {
    const first = new Date('2026-01-01T00:00:00Z');
    const p = post({ status: 'draft', publishedAt: first });
    const { res } = fakeRes();
    await adminUpdatePost(adminReq({ status: 'published' }), res);
    assert.equal(p.status, 'published');
    assert.equal(p.publishedAt.getTime(), first.getTime());
  });

  test('the first publish does set the date', async () => {
    const p = post({ status: 'draft', publishedAt: undefined });
    const { res } = fakeRes();
    const before = Date.now();
    await adminUpdatePost(adminReq({ status: 'published' }), res);
    assert.ok(p.publishedAt instanceof Date && p.publishedAt.getTime() >= before);
  });

  test('scheduling without a valid future date is rejected and not saved', async () => {
    for (const body of [{}, { scheduledAt: PAST().toISOString() }]) {
      resetRec();
      post({ status: 'draft' });
      const { res, out } = fakeRes();
      await adminUpdatePost(adminReq({ status: 'scheduled', ...body }), res);
      assert.equal(out.status, 400);
      assert.equal(rec.saves, 0);
      store.posts = [];
    }
  });

  test('a valid future date is stored; going back to draft clears it', async () => {
    const p = post({ status: 'draft' });
    const when = FUTURE();
    const a = fakeRes();
    await adminUpdatePost(adminReq({ status: 'scheduled', scheduledAt: when.toISOString() }), a.res);
    assert.equal(p.status, 'scheduled');
    assert.equal(p.scheduledAt.getTime(), when.getTime());
    const b = fakeRes();
    await adminUpdatePost(adminReq({ status: 'draft' }), b.res);
    assert.equal(p.status, 'draft');
    assert.equal(p.scheduledAt, undefined);
  });
});

// ───────────────────────────── 4. adminSetStatus ─────────────────────────────
describe('adminSetStatus', () => {
  test('returns the post with author and category populated, like every other admin endpoint', async () => {
    post({ status: 'draft' });
    const { res, out } = fakeRes();
    await adminSetStatus(adminReq({ status: 'published' }), res);
    assert.equal(out.body.message, 'Status updated');
    assert.ok(rec.populates.includes('author') && rec.populates.includes('category'));
    assert.equal(out.body.post.author.name, 'A');
  });

  test('republishing keeps the original publish date', async () => {
    const first = new Date('2026-02-02T00:00:00Z');
    const p = post({ status: 'draft', publishedAt: first });
    const { res } = fakeRes();
    await adminSetStatus(adminReq({ status: 'published' }), res);
    assert.equal(p.publishedAt.getTime(), first.getTime());
  });

  test('scheduled needs a future date', async () => {
    post({ status: 'draft' });
    const bad = fakeRes();
    await adminSetStatus(adminReq({ status: 'scheduled', scheduledAt: PAST().toISOString() }), bad.res);
    assert.equal(bad.out.status, 400);
    assert.equal(rec.saves, 0);
    const good = fakeRes();
    await adminSetStatus(adminReq({ status: 'scheduled', scheduledAt: FUTURE().toISOString() }), good.res);
    assert.equal(good.out.body.message, 'Status updated');
  });
});

// ───────────────────────────── 1. related posts + 8. public API ─────────────────────────────
describe('publicGetPost', () => {
  const pub = (over: any = {}) => post({ slug: 'p', status: 'published', publishedAt: new Date('2026-03-01'), ...over });

  test('a post with no category and no tags gets the newest posts, never an "everything uncategorised" match', async () => {
    pub({ category: undefined, tags: [] });
    rec.findQueue = [[{ _id: 'N1' }, { _id: 'N2' }, { _id: 'N3' }]];
    const { res, out } = fakeRes();
    await publicGetPost({ params: { slug: 'p' } } as any, res);
    assert.equal(rec.finds.length, 1, 'no category/tag query is issued at all');
    assert.ok(!JSON.stringify(rec.finds[0]).includes('category'));
    assert.deepEqual(rec.finds[0]._id.$nin.map(String), [VALID_ID]);
    assert.equal(out.body.related.length, 3);
  });

  test('same-category posts first, then topped up to 3 without repeats', async () => {
    pub({ category: { _id: 'C1', name: 'c' }, tags: ['x'] });
    rec.findQueue = [[{ _id: 'R1' }, { _id: 'R2' }], [{ _id: 'N1' }]];
    const { res, out } = fakeRes();
    await publicGetPost({ params: { slug: 'p' } } as any, res);
    assert.equal(rec.finds[0].$or.length, 2);
    assert.deepEqual(rec.finds[1]._id.$nin.map(String), [VALID_ID, 'R1', 'R2']);
    assert.equal(rec.limits[rec.limits.length - 1], 1, 'only the missing slot is filled');
    assert.deepEqual(out.body.related.map((r: any) => r._id), ['R1', 'R2', 'N1']);
  });

  test('a found post is cacheable for a minute; a 404 is not cached', async () => {
    pub({ tags: ['x'] });
    const ok = fakeRes();
    await publicGetPost({ params: { slug: 'p' } } as any, ok.res);
    assert.equal(ok.out.headers['Cache-Control'], 'public, max-age=60, stale-while-revalidate=300');
    const missing = fakeRes();
    await publicGetPost({ params: { slug: 'nope' } } as any, missing.res);
    assert.equal(missing.out.status, 404);
    assert.equal(missing.out.headers['Cache-Control'], undefined);
  });

  test('the author avatar is the long-lived public link', async () => {
    pub({ tags: ['x'], author: { _id: AUTHOR_ID, name: 'A', avatarKey: 'platform/avatar/a.png' } });
    const { res, out } = fakeRes();
    await publicGetPost({ params: { slug: 'p' } } as any, res);
    assert.match(out.body.post.author.avatarUrl, /^https:\/\/s3\.test\/platform\/avatar\/a\.png/);
    assert.equal(rec.s3[0].expiresInSeconds, 24 * 3600);
  });
});

describe('publicListPosts / publicListCategories', () => {
  test('junk query values are ignored (no crash), and the response is cacheable', async () => {
    const { res, out } = fakeRes();
    await publicListPosts({ query: { tag: ['a', 'b'], search: ['x'], category: ['c'], page: 'zzz', limit: '-3' } } as any, res);
    assert.deepEqual(rec.countFilter, { status: 'published' });
    assert.equal(rec.categoryFindOne, 0);
    assert.equal(out.body.page, 1);
    assert.equal(out.body.limit, 1);
    assert.equal(out.headers['Cache-Control'], 'public, max-age=60, stale-while-revalidate=300');
  });

  test('an unknown category slug returns an empty, cacheable list', async () => {
    const { res, out } = fakeRes();
    await publicListPosts({ query: { category: 'nothing' } } as any, res);
    assert.deepEqual(out.body.posts, []);
    assert.equal(out.headers['Cache-Control'], 'public, max-age=60, stale-while-revalidate=300');
  });

  test('categories list is cacheable', async () => {
    const { res, out } = fakeRes();
    await publicListCategories({} as any, res);
    assert.equal(out.headers['Cache-Control'], 'public, max-age=60, stale-while-revalidate=300');
  });
});

describe('resolvePublicAvatarUrl', () => {
  test('uses a 24h link and reuses it, so repeated responses are identical', async () => {
    const a = await resolvePublicAvatarUrl({ avatarKey: 'k1' });
    const b = await resolvePublicAvatarUrl({ avatarKey: 'k1' });
    assert.equal(a, b);
    assert.equal(rec.s3.length, 1);
    assert.equal(rec.s3[0].expiresInSeconds, 86400);
    await resolvePublicAvatarUrl({ avatarKey: 'k2' });
    assert.equal(rec.s3.length, 2);
  });

  test('no key -> legacy URL, no S3 call; S3 failure -> falls back to the legacy URL', async () => {
    assert.equal(await resolvePublicAvatarUrl({ avatarUrl: 'https://old.test/a.png' }), 'https://old.test/a.png');
    assert.equal(rec.s3.length, 0);
    s3.getPresignedDownloadUrl = async () => { throw new Error('boom'); };
    assert.equal(await resolvePublicAvatarUrl({ avatarKey: 'k9', avatarUrl: 'https://old.test/b.png' }), 'https://old.test/b.png');
    s3.getPresignedDownloadUrl = async (opts: any) => { rec.s3.push(opts); return `https://s3.test/${opts.key}?n=${rec.s3.length}`; };
  });
});

// ───────────────────────────── 8. rate limit over real HTTP ─────────────────────────────
describe('public blog routes over HTTP', () => {
  let server: ReturnType<typeof app.listen>; let base = '';
  const app = express();

  before(async () => {
    process.env.BLOG_PUBLIC_RATE_LIMIT = '3';
    const router = require('../src/routes/blog').default; // loaded now so it reads the limit above
    app.use('/api/blog', router);
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => { server.close(); delete process.env.BLOG_PUBLIC_RATE_LIMIT; });

  test('visitors get 429 after the limit, with cache headers on normal answers; admin routes are not affected', async () => {
    const statuses: number[] = [];
    let cacheHeader: string | null = null;
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/blog`);
      statuses.push(r.status);
      if (i === 0) cacheHeader = r.headers.get('cache-control');
    }
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
    assert.equal(cacheHeader, 'public, max-age=60, stale-while-revalidate=300');

    const blocked = await fetch(`${base}/api/blog/categories`); // shares the same budget
    assert.equal(blocked.status, 429);

    const admin = await fetch(`${base}/api/blog/admin`);
    assert.notEqual(admin.status, 429, 'the public limiter must not apply to admin routes');
  });
});
