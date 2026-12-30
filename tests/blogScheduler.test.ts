import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import BlogPost from '../src/models/BlogPost';
import BlogPostRevision from '../src/models/BlogPostRevision';
import BlogSlugRedirect from '../src/models/BlogSlugRedirect';
import { parseScheduledAt, MAX_SCHEDULE_DAYS } from '../src/services/blogRules';
import {
  claimNextDuePost, publishDuePosts, getScheduleSummary, DEFAULT_BATCH_LIMIT, OVERDUE_GRACE_MS,
} from '../src/services/blogScheduler';
import { createBlogScheduler, resolveIntervalSeconds, startBlogSchedulerJob } from '../src/jobs/blogScheduler';
import { adminUpdatePost, adminSetStatus, adminListPosts } from '../src/controllers/blog';

const scanner = require('../src/services/internalLinkScanner');
const VALID_ID = '507f1f77bcf86cd799439011';
const ADMIN = '507f1f77bcf86cd799439013';
const hours = (h: number) => new Date(Date.now() + h * 3600 * 1000);
const flush = () => new Promise<void>((r) => setImmediate(r));

// ───────────────────────────── stubs (no database) ─────────────────────────────
type AnyFn = (...a: any[]) => any;
const orig: Array<[any, string, AnyFn]> = [];
const stub = (obj: any, name: string, fn: AnyFn) => { orig.push([obj, name, obj[name]]); obj[name] = fn; };
const rec: any = {};
const store: { posts: any[] } = { posts: [] };
function reset() {
  Object.assign(rec, {
    claimCalls: [] as any[], claims: [] as any[], revisions: [] as any[], revisionThrows: false,
    counts: [] as any[], scheduledCount: 0, nextAt: null as any, saves: 0,
  });
}
function chain(getResult: () => any) {
  const c: any = {};
  for (const m of ['select', 'populate', 'sort', 'limit', 'skip']) c[m] = () => c;
  c.lean = async () => getResult();
  c.then = (res: AnyFn, rej: AnyFn) => Promise.resolve().then(getResult).then(res, rej);
  return c;
}

before(() => {
  stub(BlogPost, 'findOneAndUpdate', (...args: any[]) => {
    rec.claimCalls.push(args);
    return chain(() => {
      const next = rec.claims.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    });
  });
  stub(BlogPost, 'countDocuments', async (f: any) => { rec.counts.push(f); return f?.status === 'scheduled' ? rec.scheduledCount : 0; });
  stub(BlogPost, 'findOne', (f: any) => {
    if (f.status === 'scheduled' && f.scheduledAt?.$gt) return chain(() => (rec.nextAt ? { scheduledAt: rec.nextAt } : null));
    return chain(() => null);
  });
  stub(BlogPost, 'findById', (id: any) => chain(() => store.posts.find((p) => String(p._id) === String(id)) || null));
  stub(BlogPost, 'exists', async () => null);
  stub(BlogPost, 'find', () => chain(() => []));
  stub(BlogPost, 'aggregate', async () => (rec.scheduledCount ? [{ _id: 'scheduled', count: rec.scheduledCount }] : []));
  stub(BlogPostRevision, 'create', async (doc: any) => {
    if (rec.revisionThrows) throw new Error('history write failed');
    rec.revisions.push(doc); return doc;
  });
  stub(BlogSlugRedirect, 'exists', async () => null);
  stub(scanner, 'scanPost', async () => ({ created: 0, skippedExisting: 0 }));
});
after(() => { for (const [obj, name, fn] of orig.reverse()) obj[name] = fn; });
beforeEach(() => { reset(); store.posts = []; });

const due = (slug: string, extra: any = {}) => ({
  _id: `id-${slug}`, slug, title: slug, scheduledAt: hours(-1), updatedBy: ADMIN, createdBy: 'creator', ...extra,
});

// ───────────────────────────── rules ─────────────────────────────
describe('parseScheduledAt: far-future typo guard', () => {
  test('a date beyond 2 years is refused (probably the wrong year); just inside it is accepted', () => {
    const now = new Date('2026-10-21T00:00:00Z');
    const tooFar = new Date(now.getTime() + (MAX_SCHEDULE_DAYS + 1) * 86400000).toISOString();
    const okFar = new Date(now.getTime() + (MAX_SCHEDULE_DAYS - 1) * 86400000).toISOString();
    const bad = parseScheduledAt(tooFar, now);
    assert.ok(!bad.ok && /2 years/.test(bad.message));
    assert.ok(parseScheduledAt(okFar, now).ok);
  });
});

// ───────────────────────────── the claim ─────────────────────────────
describe('claimNextDuePost', () => {
  test('one atomic update: only due scheduled posts, oldest first, publishedAt keeps/sets the right date, schedule removed', async () => {
    const now = new Date('2026-10-21T10:00:00Z');
    await claimNextDuePost(now);
    const [filter, update, options] = rec.claimCalls[0];
    assert.deepEqual(filter, { status: 'scheduled', scheduledAt: { $lte: now } });
    assert.ok(Array.isArray(update) && update.length === 1, 'must be a pipeline update so publishedAt can use scheduledAt');
    const set = update[0].$set;
    assert.equal(set.status, 'published');
    assert.deepEqual(set.publishedAt, { $ifNull: ['$publishedAt', '$scheduledAt'] });
    assert.equal(set.scheduledAt, '$$REMOVE');
    assert.equal(set.updatedAt, now);
    assert.deepEqual(options.sort, { scheduledAt: 1 });
    assert.equal(options.returnDocument, 'before');
    assert.equal(options.updatePipeline, true);
  });
});

// ───────────────────────────── publishDuePosts ─────────────────────────────
describe('publishDuePosts', () => {
  test('publishes everything that is due, one claim at a time, until nothing is left', async () => {
    rec.claims = [due('a'), due('b'), due('c'), null];
    const r = await publishDuePosts();
    assert.deepEqual(r, { published: 3, failed: 0, slugs: ['a', 'b', 'c'] });
    assert.equal(rec.claimCalls.length, 4);
  });

  test('nothing due: a no-op that makes exactly one cheap query', async () => {
    const r = await publishDuePosts();
    assert.deepEqual(r, { published: 0, failed: 0, slugs: [] });
    assert.equal(rec.claimCalls.length, 1);
  });

  test('all claims in one run share one "now", so a run cannot chase posts that become due while it works', async () => {
    rec.claims = [due('a'), due('b'), null];
    const now = new Date('2026-10-21T10:00:00Z');
    await publishDuePosts({ now });
    assert.ok(rec.claimCalls.every((c: any[]) => c[0].scheduledAt.$lte === now));
  });

  test('a batch limit keeps one run bounded (the rest waits for the next run)', async () => {
    rec.claims = Array.from({ length: 10 }, (_, i) => due(`p${i}`));
    const r = await publishDuePosts({ limit: 4 });
    assert.equal(r.published, 4);
    assert.equal(rec.claims.length, 6, 'the other posts were not touched');
    assert.equal(DEFAULT_BATCH_LIMIT, 50);
  });

  test('writes a History entry credited to the admin who scheduled it, marked as done by the scheduler', async () => {
    const when = new Date('2026-10-21T09:00:00Z');
    rec.claims = [due('a', { scheduledAt: when }), null];
    await publishDuePosts();
    assert.equal(rec.revisions.length, 1);
    const rev = rec.revisions[0];
    assert.equal(rev.post, 'id-a');
    assert.equal(rev.changedBy, ADMIN);
    assert.equal(rev.action, 'status_changed');
    assert.deepEqual(rev.changes, [
      { field: 'status', from: 'scheduled', to: 'published' },
      { field: 'scheduledAt', from: when.toISOString(), to: null },
      { field: 'publishedBy', from: null, to: 'scheduler' },
    ]);
  });

  test('falls back to the creator when nobody edited the post since it was created', async () => {
    rec.claims = [due('a', { updatedBy: undefined }), null];
    await publishDuePosts();
    assert.equal(rec.revisions[0].changedBy, 'creator');
  });

  test('a failed History write never undoes or hides a publish, and the run carries on', async () => {
    rec.revisionThrows = true;
    rec.claims = [due('a'), due('b'), null];
    const r = await publishDuePosts();
    assert.deepEqual(r, { published: 2, failed: 0, slugs: ['a', 'b'] });
  });

  test('a database error stops the run cleanly (reported, not thrown) and keeps what was already published', async () => {
    rec.claims = [due('a'), new Error('connection lost'), due('never-reached')];
    const r = await publishDuePosts();
    assert.equal(r.published, 1);
    assert.equal(r.failed, 1);
    assert.deepEqual(r.slugs, ['a']);
  });
});

// ───────────────────────────── health summary ─────────────────────────────
describe('getScheduleSummary', () => {
  test('"overdue" only counts posts past their time by more than the grace period', async () => {
    rec.scheduledCount = 3; rec.nextAt = new Date('2026-12-01T00:00:00Z');
    const now = new Date('2026-10-21T10:00:00Z');
    const s = await getScheduleSummary(now);
    assert.equal(s.overdue, 3);
    assert.equal(s.nextAt!.toISOString(), '2026-12-01T00:00:00.000Z');
    const filter = rec.counts.find((f: any) => f.status === 'scheduled');
    assert.equal(filter.scheduledAt.$lte.getTime(), now.getTime() - OVERDUE_GRACE_MS);
  });
  test('nothing scheduled -> zeros and null', async () => {
    const s = await getScheduleSummary();
    assert.deepEqual(s, { overdue: 0, nextAt: null });
  });
});

// ───────────────────────────── the timer job ─────────────────────────────
function fakeTimers() {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t: any) => { t.cleared = true; },
    live: () => timers.filter((t) => !t.cleared),
    async fireLatest() { const t = this.live().pop()!; t.fn(); await flush(); await flush(); },
  };
}
const okResult = { published: 0, failed: 0, slugs: [] as string[] };

describe('createBlogScheduler', () => {
  test('start() checks immediately (startup catch-up), then schedules the next check with +-10% jitter', async () => {
    const ft = fakeTimers(); let runs = 0;
    const lo = createBlogScheduler({ intervalMs: 30000, run: async () => { runs += 1; return okResult; }, setTimer: ft.setTimer, clearTimer: ft.clearTimer, random: () => 0 });
    lo.start(); await flush(); await flush();
    assert.equal(runs, 1, 'first check happens right away');
    assert.equal(ft.live().length, 1);
    assert.equal(ft.live()[0].ms, 27000);          // 0.9 x 30s
    lo.stop();
    const ft2 = fakeTimers();
    const hi = createBlogScheduler({ intervalMs: 30000, run: async () => okResult, setTimer: ft2.setTimer, clearTimer: ft2.clearTimer, random: () => 1 });
    hi.start(); await flush(); await flush();
    assert.equal(ft2.live()[0].ms, 33000);         // 1.1 x 30s
    hi.stop();
  });

  test('keeps running on every timer fire', async () => {
    const ft = fakeTimers(); let runs = 0;
    const s = createBlogScheduler({ intervalMs: 1000, run: async () => { runs += 1; return okResult; }, setTimer: ft.setTimer, clearTimer: ft.clearTimer, random: () => 0.5 });
    s.start(); await flush(); await flush();
    await ft.fireLatest(); await ft.fireLatest();
    assert.equal(runs, 3);
    s.stop();
  });

  test('never overlaps: a check that is still running makes another one a no-op', async () => {
    const ft = fakeTimers(); let runs = 0; let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = createBlogScheduler({ intervalMs: 1000, run: async () => { runs += 1; await gate; return okResult; }, setTimer: ft.setTimer, clearTimer: ft.clearTimer });
    const first = s.tick();
    const second = await s.tick();
    assert.equal(second, false);
    assert.equal(runs, 1);
    release(); assert.equal(await first, true);
    assert.equal(await s.tick(), true, 'free again once the first finished');
    assert.equal(runs, 2);
  });

  test('the next check is scheduled only AFTER the current one finishes (no timer while it runs)', async () => {
    const ft = fakeTimers(); let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = createBlogScheduler({ intervalMs: 1000, run: async () => { await gate; return okResult; }, setTimer: ft.setTimer, clearTimer: ft.clearTimer });
    s.start(); await flush();
    assert.equal(ft.live().length, 0);
    release(); await flush(); await flush();
    assert.equal(ft.live().length, 1);
    s.stop();
  });

  test('stop() clears the timer and nothing runs afterwards, even if stopped mid-check', async () => {
    const ft = fakeTimers(); let runs = 0; let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = createBlogScheduler({ intervalMs: 1000, run: async () => { runs += 1; await gate; return okResult; }, setTimer: ft.setTimer, clearTimer: ft.clearTimer });
    s.start(); await flush();
    s.stop();                       // while the first check is in flight
    release(); await flush(); await flush();
    assert.equal(ft.live().length, 0, 'no new timer after stop');
    assert.equal(runs, 1);
  });

  test('start() twice does not double the work', async () => {
    const ft = fakeTimers(); let runs = 0;
    const s = createBlogScheduler({ intervalMs: 1000, run: async () => { runs += 1; return okResult; }, setTimer: ft.setTimer, clearTimer: ft.clearTimer });
    s.start(); s.start(); await flush(); await flush();
    assert.equal(runs, 1);
    assert.equal(ft.live().length, 1);
    s.stop();
  });

  test('a failing run is logged and the schedule carries on (one bad moment does not kill publishing)', async () => {
    const ft = fakeTimers(); const errors: string[] = []; let calls = 0;
    const s = createBlogScheduler({
      intervalMs: 1000, setTimer: ft.setTimer, clearTimer: ft.clearTimer,
      run: async () => { calls += 1; if (calls === 1) throw new Error('boom'); return okResult; },
      logError: (m) => errors.push(m),
    });
    s.start(); await flush(); await flush();
    assert.equal(errors.length, 1);
    assert.equal(ft.live().length, 1, 'still scheduled');
    await ft.fireLatest();
    assert.equal(calls, 2);
    s.stop();
  });

  test('logs what it published, and reports partial failures', async () => {
    const ft = fakeTimers(); const logs: string[] = []; const errors: string[] = [];
    const s = createBlogScheduler({
      intervalMs: 1000, setTimer: ft.setTimer, clearTimer: ft.clearTimer,
      run: async () => ({ published: 2, failed: 1, slugs: ['one', 'two'] }),
      log: (m) => logs.push(m), logError: (m) => errors.push(m),
    });
    await s.tick();
    assert.deepEqual(logs, ['[blogScheduler] published 2 post(s): one, two']);
    assert.equal(errors.length, 1);
  });

  test('stays quiet when there is nothing to publish (no log noise every 30 seconds)', async () => {
    const logs: string[] = [];
    const s = createBlogScheduler({ intervalMs: 1000, run: async () => okResult, log: (m) => logs.push(m) });
    await s.tick();
    assert.equal(logs.length, 0);
  });
});

describe('startBlogSchedulerJob / resolveIntervalSeconds', () => {
  test('interval: default 30s, never below 5s or above 1 hour, junk falls back to the default', () => {
    assert.equal(resolveIntervalSeconds(undefined), 30);
    assert.equal(resolveIntervalSeconds(''), 30);
    assert.equal(resolveIntervalSeconds('abc'), 30);
    assert.equal(resolveIntervalSeconds('-10'), 30);
    assert.equal(resolveIntervalSeconds('1'), 5);
    assert.equal(resolveIntervalSeconds('60'), 60);
    assert.equal(resolveIntervalSeconds('999999'), 3600);
  });

  test('BLOG_SCHEDULER_DISABLED=true turns it off', () => {
    process.env.BLOG_SCHEDULER_DISABLED = 'true';
    const origLog = console.log; const lines: string[] = []; console.log = (m: any) => lines.push(String(m));
    try { assert.equal(startBlogSchedulerJob(), null); } finally { console.log = origLog; delete process.env.BLOG_SCHEDULER_DISABLED; }
    assert.ok(lines.some((l) => /disabled/.test(l)));
  });

  test('otherwise it starts, runs a first check right away, and can be stopped', async () => {
    const origLog = console.log; console.log = () => {};
    let s;
    try { s = startBlogSchedulerJob(); } finally { console.log = origLog; }
    assert.ok(s);
    await flush(); await flush();
    assert.ok(rec.claimCalls.length >= 1, 'the startup catch-up check ran');
    s!.stop();
  });
});

// ───────────────────────────── controllers: history + list summary ─────────────────────────────
function fakeRes() {
  const out: any = { headers: {} };
  const res: any = { status(c: number) { out.status = c; return res; }, json(b: any) { out.body = b; return res; }, set(k: string, v: string) { out.headers[k] = v; return res; } };
  return { res, out };
}
const adminReq = (body: any, extra: any = {}) => ({ userId: ADMIN, params: { id: VALID_ID }, body, query: {}, ...extra } as any);
function post(over: any = {}) {
  const doc: any = {
    _id: VALID_ID, title: 'T', slug: 'a-post', status: 'draft', content: '', tags: [], seo: {}, author: { _id: 'A1', name: 'A' },
    save: async () => { rec.saves += 1; }, ...over,
  };
  store.posts.push(doc); return doc;
}

describe('History records the schedule', () => {
  test('scheduling a draft logs the status change AND the time', async () => {
    post({ status: 'draft' });
    const when = hours(48);
    await adminUpdatePost(adminReq({ status: 'scheduled', scheduledAt: when.toISOString() }), fakeRes().res);
    const fields = rec.revisions[0].changes.map((c: any) => c.field);
    assert.ok(fields.includes('status') && fields.includes('scheduledAt'));
    const sched = rec.revisions[0].changes.find((c: any) => c.field === 'scheduledAt');
    assert.deepEqual(sched, { field: 'scheduledAt', from: null, to: when.toISOString() });
  });

  test('moving the time of a scheduled post logs just the time (from -> to)', async () => {
    const t1 = hours(24), t2 = hours(72);
    post({ status: 'scheduled', scheduledAt: t1 });
    await adminUpdatePost(adminReq({ status: 'scheduled', scheduledAt: t2.toISOString() }), fakeRes().res);
    assert.deepEqual(rec.revisions[0].changes, [{ field: 'scheduledAt', from: t1.toISOString(), to: t2.toISOString() }]);
  });

  test('unscheduling logs the old time going to nothing', async () => {
    const t1 = hours(24);
    post({ status: 'scheduled', scheduledAt: t1 });
    await adminUpdatePost(adminReq({ status: 'draft' }), fakeRes().res);
    const sched = rec.revisions[0].changes.find((c: any) => c.field === 'scheduledAt');
    assert.deepEqual(sched, { field: 'scheduledAt', from: t1.toISOString(), to: null });
  });

  test('saving a scheduled post without touching its time adds no schedule entry', async () => {
    const t1 = hours(24);
    post({ status: 'scheduled', scheduledAt: t1 });
    await adminUpdatePost(adminReq({ title: 'New title', status: 'scheduled', scheduledAt: t1.toISOString() }), fakeRes().res);
    const fields = rec.revisions[0].changes.map((c: any) => c.field);
    assert.deepEqual(fields, ['title']);
  });

  test('rescheduling through the status endpoint is recorded even though the status did not change', async () => {
    const t1 = hours(24), t2 = hours(30);
    post({ status: 'scheduled', scheduledAt: t1 });
    await adminSetStatus(adminReq({ status: 'scheduled', scheduledAt: t2.toISOString() }), fakeRes().res);
    assert.equal(rec.revisions.length, 1);
    assert.deepEqual(rec.revisions[0].changes, [{ field: 'scheduledAt', from: t1.toISOString(), to: t2.toISOString() }]);
  });
});

describe('adminListPosts schedule summary', () => {
  test('includes when the next post goes live and how many are overdue', async () => {
    rec.scheduledCount = 2; rec.nextAt = new Date('2026-12-25T09:00:00Z');
    const { res, out } = fakeRes();
    await adminListPosts(adminReq({}, { query: {} }), res);
    assert.equal(out.body.statusCounts.scheduled, 2);
    assert.equal(out.body.scheduled.nextAt.toISOString(), '2026-12-25T09:00:00.000Z');
    assert.equal(out.body.scheduled.overdue, 2);
  });
  test('with nothing scheduled it stays cheap (no extra queries) and returns zeros', async () => {
    const { res, out } = fakeRes();
    await adminListPosts(adminReq({}, { query: {} }), res);
    assert.deepEqual(out.body.scheduled, { overdue: 0, nextAt: null });
    assert.ok(!rec.counts.some((f: any) => f?.status === 'scheduled'), 'no scheduled-count query when none are scheduled');
  });
});
