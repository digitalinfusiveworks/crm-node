/**
 * Scheduled publishing against a REAL MongoDB.
 *
 * Skipped unless you opt in, because it needs a running database and it ERASES the one it connects to:
 *
 *   PowerShell:  $env:TEST_MONGO_URI="mongodb://127.0.0.1:27017/blog_scheduler_test"; npm test
 *
 * Safety: the database name in the URI must contain "test", otherwise the whole file refuses to run.
 * Never point this at your real database.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import BlogPost from '../src/models/BlogPost';
import BlogAuthor from '../src/models/BlogAuthor';
import BlogPostRevision from '../src/models/BlogPostRevision';
import { publishDuePosts, getScheduleSummary } from '../src/services/blogScheduler';
import { createBlogScheduler } from '../src/jobs/blogScheduler';
import { adminCreatePost, adminUpdatePost, publicGetPost, publicListPosts } from '../src/controllers/blog';

const URI = process.env.TEST_MONGO_URI || '';
const dbNameOf = (uri: string) => { try { return new URL(uri).pathname.replace(/^\//, '').split('?')[0]; } catch { return ''; } };
const skip: string | false = !URI
  ? 'set TEST_MONGO_URI (e.g. mongodb://127.0.0.1:27017/blog_scheduler_test) to run the real-database tests'
  : !/test/i.test(dbNameOf(URI))
    ? 'REFUSED: the database name in TEST_MONGO_URI must contain "test" because this file erases it'
    : false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ago = (min: number) => new Date(Date.now() - min * 60000);
const ahead = (min: number) => new Date(Date.now() + min * 60000);
function fakeRes() {
  const out: any = { headers: {} };
  const res: any = { status(c: number) { out.status = c; return res; }, json(b: any) { out.body = b; return res; }, set(k: string, v: string) { out.headers[k] = v; return res; } };
  return { res, out };
}

describe('scheduled publishing on a real MongoDB', { skip }, () => {
  const ADMIN = new mongoose.Types.ObjectId();
  let author: any;
  let n = 0;

  const mk = (extra: any = {}) => {
    n += 1;
    return BlogPost.create({ title: `Post ${n}`, slug: `post-${n}`, author: author._id, createdBy: ADMIN, ...extra });
  };
  const reload = (id: any) => BlogPost.findById(id).lean() as any;
  const clean = async () => { await BlogPost.deleteMany({}); await BlogPostRevision.deleteMany({}); };

  before(async () => {
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    await Promise.all([BlogPost.init(), BlogPostRevision.init()]);
    author = await BlogAuthor.create({ name: 'Dana Frost', position: 'Analyst', createdBy: ADMIN });
  });
  after(async () => {
    if (mongoose.connection.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }
  });

  test('publishes what is due and leaves everything else exactly as it was', async () => {
    await clean();
    const dueA = await mk({ status: 'scheduled', scheduledAt: ago(30) });
    const dueB = await mk({ status: 'scheduled', scheduledAt: ago(5) });
    const future = await mk({ status: 'scheduled', scheduledAt: ahead(60) });
    const draft = await mk({ status: 'draft' });
    const noDate = await mk({ status: 'scheduled' }); // legacy bad data: can never publish, must not be touched
    const live = await mk({ status: 'published', publishedAt: ago(1000) });

    const r = await publishDuePosts();
    assert.equal(r.published, 2);
    assert.equal(r.failed, 0);
    assert.deepEqual(r.slugs, [dueA.slug, dueB.slug], 'oldest due first');

    for (const p of [dueA, dueB]) {
      const d = await reload(p._id);
      assert.equal(d.status, 'published');
      assert.equal(d.scheduledAt, undefined, 'the schedule is cleared');
    }
    assert.equal((await reload(future._id)).status, 'scheduled');
    assert.equal((await reload(draft._id)).status, 'draft');
    assert.equal((await reload(noDate._id)).status, 'scheduled');
    assert.equal((await reload(live._id)).status, 'published');
  });

  test('the publish date is the time the author chose, not when the worker ran; an earlier publish date is kept', async () => {
    await clean();
    const when = ago(180); // 3 hours ago: as if the server had been down
    const first = await mk({ status: 'scheduled', scheduledAt: when });
    const earlierDate = new Date('2026-01-01T00:00:00Z');
    const republished = await mk({ status: 'scheduled', scheduledAt: ago(10), publishedAt: earlierDate });

    await publishDuePosts();
    assert.equal((await reload(first._id)).publishedAt.getTime(), when.getTime());
    assert.equal((await reload(republished._id)).publishedAt.getTime(), earlierDate.getTime());
  });

  test('six competing workers (like several server instances) publish every post exactly once', async () => {
    await clean();
    const ids = [];
    for (let i = 0; i < 20; i += 1) ids.push((await mk({ status: 'scheduled', scheduledAt: ago(60 - i) }))._id);

    const results = await Promise.all(Array.from({ length: 6 }, () => publishDuePosts()));
    const all = results.flatMap((r) => r.slugs);
    assert.equal(results.reduce((a, r) => a + r.published, 0), 20);
    assert.equal(new Set(all).size, 20, 'no post was published twice');
    assert.equal(await BlogPost.countDocuments({ status: 'published' }), 20);
    assert.equal(await BlogPost.countDocuments({ status: 'scheduled' }), 0);
    // exactly one History entry per post, even with six workers racing
    const perPost = await BlogPostRevision.aggregate([{ $group: { _id: '$post', c: { $sum: 1 } } }]);
    assert.equal(perPost.length, 20);
    assert.ok(perPost.every((p) => p.c === 1));
  });

  test('History shows who and how: status, the time it was scheduled for, and "scheduler"', async () => {
    await clean();
    const when = ago(10);
    const p = await mk({ status: 'scheduled', scheduledAt: when, updatedBy: ADMIN });
    await publishDuePosts();
    const rev: any = await BlogPostRevision.findOne({ post: p._id }).lean();
    assert.equal(String(rev.changedBy), String(ADMIN));
    assert.equal(rev.action, 'status_changed');
    assert.deepEqual(rev.changes.map((c: any) => [c.field, c.from, c.to]), [
      ['status', 'scheduled', 'published'],
      ['scheduledAt', when.toISOString(), null],
      ['publishedBy', null, 'scheduler'],
    ]);
  });

  test('a batch limit bounds one run; the next run finishes the rest', async () => {
    await clean();
    for (let i = 0; i < 5; i += 1) await mk({ status: 'scheduled', scheduledAt: ago(50 - i) });
    assert.equal((await publishDuePosts({ limit: 2 })).published, 2);
    assert.equal(await BlogPost.countDocuments({ status: 'scheduled' }), 3);
    assert.equal((await publishDuePosts({ limit: 50 })).published, 3);
  });

  test('the "is anything due" lookup uses the small partial index (stays fast on a big blog)', async () => {
    await clean();
    await mk({ status: 'scheduled', scheduledAt: ahead(5) });
    const plan: any = await BlogPost.find({ status: 'scheduled', scheduledAt: { $lte: new Date() } }).sort({ scheduledAt: 1 }).explain('queryPlanner');
    const text = JSON.stringify(plan.queryPlanner.winningPlan);
    assert.ok(text.includes('IXSCAN'), `expected an index scan, got: ${text}`);
    assert.ok(text.includes('scheduledAt_1'), 'expected the partial scheduledAt index');
    assert.ok(!text.includes('COLLSCAN'));
  });

  test('schedule summary: next time and overdue count come from real data', async () => {
    await clean();
    const nextOne = ahead(90);
    await mk({ status: 'scheduled', scheduledAt: ahead(300) });
    await mk({ status: 'scheduled', scheduledAt: nextOne });
    await mk({ status: 'scheduled', scheduledAt: ago(10) });   // stuck: past its time by more than the grace period
    await mk({ status: 'scheduled', scheduledAt: ago(0.2) });  // due just now: not "overdue" yet
    const s = await getScheduleSummary();
    assert.equal(s.overdue, 1);
    assert.equal(s.nextAt!.getTime(), nextOne.getTime());
  });

  test('full lifecycle through the real admin and public endpoints: scheduled is hidden, then it goes live', async () => {
    await clean();
    const when = new Date(Date.now() + 1500);
    const created = fakeRes();
    await adminCreatePost({ userId: String(ADMIN), body: { title: 'Launch day', author: String(author._id), status: 'scheduled', scheduledAt: when.toISOString(), content: '<p>Hello</p>' } } as any, created.res);
    assert.equal(created.out.status, 201);
    const slug = created.out.body.post.slug;

    // before its time: not visible to the public, and the scheduler leaves it alone
    const hidden = fakeRes(); await publicGetPost({ params: { slug } } as any, hidden.res);
    assert.equal(hidden.out.status, 404);
    assert.equal((await publishDuePosts()).published, 0);

    await sleep(1700);
    assert.equal((await publishDuePosts()).published, 1);

    const live = fakeRes(); await publicGetPost({ params: { slug } } as any, live.res);
    assert.equal(live.out.body.post.title, 'Launch day');
    assert.equal(new Date(live.out.body.post.publishedAt).getTime(), when.getTime(), 'dated at the scheduled time');
    const list = fakeRes(); await publicListPosts({ query: {} } as any, list.res);
    assert.ok(list.out.body.posts.some((p: any) => p.slug === slug));

    const history = (await BlogPostRevision.find({ post: created.out.body.post._id }).sort({ createdAt: 1 }).lean()) as any[];
    assert.deepEqual(history.map((h) => h.action), ['created', 'status_changed']);
  });

  test('editing a scheduled post keeps its schedule; back to draft clears it; a past time is refused and changes nothing', async () => {
    await clean();
    const when = ahead(120);
    const p = await mk({ status: 'scheduled', scheduledAt: when });
    const call = (body: any) => { const r = fakeRes(); return adminUpdatePost({ userId: String(ADMIN), params: { id: String(p._id) }, body } as any, r.res).then(() => r.out); };

    await call({ title: 'Renamed', status: 'scheduled', scheduledAt: when.toISOString() });
    let d = await reload(p._id);
    assert.equal(d.title, 'Renamed');
    assert.equal(d.status, 'scheduled');
    assert.equal(d.scheduledAt.getTime(), when.getTime());

    const refused = await call({ status: 'scheduled', scheduledAt: ago(5).toISOString() });
    assert.equal(refused.status, 400);
    d = await reload(p._id);
    assert.equal(d.scheduledAt.getTime(), when.getTime(), 'unchanged after a refused request');

    await call({ status: 'draft' });
    d = await reload(p._id);
    assert.equal(d.status, 'draft');
    assert.equal(d.scheduledAt, undefined);
    assert.equal((await publishDuePosts()).published, 0, 'a draft is never published');
  });

  test('the running job publishes a post when its time arrives, then stops cleanly', async () => {
    await clean();
    const p = await mk({ status: 'scheduled', scheduledAt: new Date(Date.now() + 400) });
    const logs: string[] = [];
    const s = createBlogScheduler({ intervalMs: 60, log: (m) => logs.push(m) });
    s.start();
    let published = false;
    for (let i = 0; i < 60 && !published; i += 1) { await sleep(50); published = (await reload(p._id)).status === 'published'; }
    s.stop();
    assert.ok(published, 'the post went live without anyone calling it by hand');
    assert.ok(logs.some((l) => l.includes(p.slug)));

    const later = await mk({ status: 'scheduled', scheduledAt: new Date(Date.now() + 200) });
    await sleep(400);
    assert.equal((await reload(later._id)).status, 'scheduled', 'stopped: it no longer publishes');
  });

  test('startup catch-up: posts that came due while the server was down go live on the first check', async () => {
    await clean();
    const missed = ago(3 * 60);
    const p = await mk({ status: 'scheduled', scheduledAt: missed });
    const s = createBlogScheduler({ intervalMs: 60000 });
    s.start();
    for (let i = 0; i < 40; i += 1) { await sleep(25); if ((await reload(p._id)).status === 'published') break; }
    s.stop();
    const d = await reload(p._id);
    assert.equal(d.status, 'published');
    assert.equal(d.publishedAt.getTime(), missed.getTime());
  });
});
