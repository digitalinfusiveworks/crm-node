/**
 * The SEO audit module against a REAL MongoDB and a real local "website".
 *
 * Skipped unless you opt in (it erases the database it connects to):
 *   TEST_MONGO_URI="mongodb://127.0.0.1:27017/seo_audit_test" npm run test:node
 * The database name must contain "test".
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-do-not-use-in-prod-0123456789abcdef';
process.env.SEO_AUDIT_ALLOW_PRIVATE_HOSTS = 'true'; // the fixture site lives on 127.0.0.1 (never honoured in production)
process.env.SEO_AUDIT_WORKER_DISABLED = 'true';
process.env.SEO_RATE_LIMIT_SCALE = '1000'; // one test user makes far more calls per minute than a person would

const URI = process.env.TEST_MONGO_URI || '';
const dbName = (u: string) => { try { return new URL(u).pathname.replace(/^\//, '').split('?')[0]; } catch { return ''; } };
const skip: string | false = !URI ? 'set TEST_MONGO_URI to run the real-database SEO audit tests' : !/test/i.test(dbName(URI)) ? 'REFUSED: the database name must contain "test"' : false;

describe('SEO audit module on a real MongoDB', { skip }, () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const mongoose = require('mongoose');
  const jwt = require('jsonwebtoken');
  const request = require('supertest');
  let app: any; let M: any; let Q: any; let S: any; let I: any; let SSRF: any;
  let server: http.Server; let base = '';
  const hits: string[] = [];
  const state = { fixed: false, mutate: {} as Record<string, string>, delayMs: 0 };

  const goodHtml = (path: string, extra = '') => `<!doctype html><html lang="en"><head><title>${path.slice(1) || 'home'} field sales CRM software for teams</title>
<meta name="description" content="Field sales CRM that tracks visits, routes and follow-ups for teams on the road, with live location and offline notes."><link rel="canonical" href="${base}${path}">
<meta name="viewport" content="width=device-width, initial-scale=1"></head><body><header><nav><a href="/">Home</a></nav></header><main><h1>Field sales CRM ${path}</h1>
<h2>Plan</h2><p>${('Field sales teams plan visits and log every call with care. ' + path + ' ').repeat(45)}</p><h2>Follow</h2><p>${'Reps close more when follow ups are never missed. '.repeat(20)}</p>
<a href="/good">good</a> <a href="/two">two</a> <a href="/three">three</a> <a href="/secret/x">secret</a> ${extra}</main><footer>f</footer></body></html>`;
  const BAD = '<!doctype html><html><head></head><body><h1>One</h1><h1>Two</h1><p>Short.</p><a href="/gone">gone</a><img src="/a.png"></body></html>';
  const SHELL = '<!doctype html><html lang="en"><head><title>App</title><meta name="viewport" content="width=device-width"></head><body><div id="root"></div><script type="module" src="/assets/a.js"></script></body></html>';

  const handler: http.RequestListener = (req, res) => {
    const url = new URL(req.url || '/', base || 'http://x');
    const p = url.pathname;
    hits.push(p);
    const send = (code: number, body: string, type = 'text/html', headers: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': type, ...headers }); res.end(req.method === 'HEAD' ? undefined : body); };
    if (state.delayMs && p === '/slow') return void setTimeout(() => send(200, goodHtml(p)), state.delayMs);
    if (p === '/robots.txt') return send(200, 'User-agent: *\nDisallow: /secret\nSitemap: ' + base + '/sitemap.xml', 'text/plain');
    if (p === '/sitemap.xml') return send(200, `<urlset><url><loc>${base}/good</loc></url><url><loc>${base}/two</loc></url><url><loc>${base}/three</loc></url></urlset>`, 'application/xml');
    if (p === '/twin' || p === '/twin/') return send(200, goodHtml('/twin'));                           // both addresses declare the canonical base/twin
    if (p === '/split') return send(200, goodHtml('/split'));
    if (p === '/split/') return send(200, goodHtml('/split').replace(/<link rel="canonical"[^>]*>/, ''));  // the other address declares none
    if (p === '/gone') return send(404, 'nope');
    if (p === '/a.png') return send(200, 'x', 'image/png', { 'content-length': '1' });
    if (p === '/bad') return send(200, state.fixed ? goodHtml(p) : BAD);
    if (p === '/shell') return send(200, SHELL);
    if (p === '/redir') return send(301, '', 'text/plain', { location: base + '/good' });
    if (p === '/loop-a') return send(302, '', 'text/plain', { location: base + '/loop-b' });
    if (p === '/loop-b') return send(302, '', 'text/plain', { location: base + '/loop-a' });
    if (p === '/offsite') return send(302, '', 'text/plain', { location: 'http://example.org/x' });
    if (p === '/big') return send(200, '<html><body>' + 'x'.repeat(2_000_000) + '</body></html>');
    if (p === '/noindex') return send(200, goodHtml(p).replace('</head>', '<meta name="robots" content="noindex"></head>'));
    if (p === '/dup1' || p === '/dup2') return send(200, goodHtml('/dup').replace(/<link rel="canonical"[^>]*>/, ''));
    if (['/good', '/two', '/three', '/slow'].includes(p) || state.mutate[p] !== undefined) return send(200, state.mutate[p] ?? goodHtml(p));
    return send(404, 'not found');
  };

  const sign = (id: string, accountType: string, tv = 0) => jwt.sign({ id, accountType, tv }, process.env.JWT_SECRET!);
  let superId = ''; let superTok = '';
  const staffTok = async (name: string, permissions: any) => {
    const s = await M.AdminStaff.create({ name, email: `${name.toLowerCase().replace(/\W/g, '')}@t.test`, password: 'Passw0rd!xyz', type: 'staff', permissions, createdBy: superId });
    return { id: String(s._id), tok: sign(String(s._id), 'staff', s.tokenVersion) };
  };
  const api = (tok: string) => ({
    get: (p: string) => request(app).get(`/api/seo-audit${p}`).set('Authorization', `Bearer ${tok}`),
    post: (p: string, b: any = {}) => request(app).post(`/api/seo-audit${p}`).set('Authorization', `Bearer ${tok}`).send(b),
    patch: (p: string, b: any = {}) => request(app).patch(`/api/seo-audit${p}`).set('Authorization', `Bearer ${tok}`).send(b),
    del: (p: string) => request(app).delete(`/api/seo-audit${p}`).set('Authorization', `Bearer ${tok}`),
  });
  const drain = async (deps: any = {}) => { let n = 0; for (let i = 0; i < 60; i++) { const ran = await Q.runWorkerTick(3, { sleep: async () => undefined, ...deps }); n += ran; if (!ran) break; } return n; };
  const pageByPath = (path: string) => M.SeoPage.findOne({ path });
  const syncPages = (paths: string[]) => api(superTok).post('/pages/sync', { pages: paths.map((p) => ({ path: p, title: `Page ${p}`, category: 'Test' })) });

  before(async () => {
    server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    M = {
      SeoPage: require('../src/models/SeoPage').default, SeoAuditRun: require('../src/models/SeoAuditRun').default, SeoCheckResult: require('../src/models/SeoCheckResult').default,
      SeoIssue: require('../src/models/SeoIssue').default, SeoAuditJob: require('../src/models/SeoAuditJob').default, SeoAuditSchedule: require('../src/models/SeoAuditSchedule').default,
      SeoSettings: require('../src/models/SeoSettings').default, SeoNotification: require('../src/models/SeoNotification').default, SeoVerificationLog: require('../src/models/SeoVerificationLog').default,
      SeoChecklistRule: require('../src/models/SeoChecklistRule').default, SeoActivity: require('../src/models/SeoActivity').default,
      AdminStaff: require('../src/models/AdminStaff').default, SuperAdmin: require('../src/models/SuperAdmin').default, SeoIssueComment: require('../src/models/SeoIssueComment').default,
    };
    Q = require('../src/services/seo/queue'); S = require('../src/services/seo/settings'); I = require('../src/services/seo/issues'); SSRF = require('../src/services/seo/safeFetch');
    await require('../src/jobs/seoAudit').ensureSeoIndexes();
    app = require('../src/app').default;
    const sa = await M.SuperAdmin.create({ name: 'Root Admin', email: 'root@t.test', password: 'Passw0rd!xyz' });
    superId = String(sa._id); superTok = sign(superId, 'superadmin');
  });
  after(async () => { await new Promise((r) => server.close(r)); await mongoose.connection.dropDatabase().catch(() => undefined); await mongoose.disconnect(); });

  beforeEach(async () => {
    for (const k of ['SeoPage', 'SeoAuditRun', 'SeoCheckResult', 'SeoIssue', 'SeoAuditJob', 'SeoAuditSchedule', 'SeoNotification', 'SeoVerificationLog', 'SeoIssueComment', 'SeoActivity']) await M[k].deleteMany({});
    await M.SeoSettings.deleteMany({}); await M.AdminStaff.deleteMany({});
    S.clearSettingsCache(); require('../src/services/seo/sitemap').clearSitemapCache();
    await M.SeoSettings.create({ key: 'default', baseUrl: base, pagespeedEnabled: false, checkExternalLinks: false, requestDelayMs: 0, maxImagesChecked: 5 });
    S.clearSettingsCache(); state.fixed = false; state.mutate = {}; state.delayMs = 0; hits.length = 0;
  });

  // ── the engine, end to end ─────────────────────────────────────────────────────────────────
  describe('an audit run', () => {
    test('audits a real page: 110 stored results, a score, the page updated, and the fixture was actually fetched', async () => {
      await syncPages(['/good']);
      const page = await pageByPath('/good');
      const r = await api(superTok).post(`/pages/${page._id}/audits`, { mode: 'html' });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      const ran = await drain();
      assert.equal(ran, 1);
      const run = await M.SeoAuditRun.findById(r.body.runId);
      assert.equal(run.status, 'completed');
      assert.equal(await M.SeoCheckResult.countDocuments({ auditRunId: run._id }), 110);
      assert.equal(typeof run.score, 'number');
      assert.equal(run.summary.total, 110);
      assert.equal(run.templateVersion, 1);
      assert.equal(run.scoringPolicyVersion, 1);
      const fresh = await pageByPath('/good');
      assert.equal(fresh.latestSeoScore, run.score);
      assert.equal(fresh.auditStatus, 'completed');
      assert.ok(hits.includes('/good') && hits.includes('/robots.txt') && hits.includes('/sitemap.xml'));
      const res = await M.SeoCheckResult.findOne({ auditRunId: run._id, ruleKey: 'tech.sitemap_inclusion' });
      assert.equal(res.status, 'pass');
    });

    test('a badly built page fails the right checks and raises one issue per failing rule (not for aliases, manual or n/a rows)', async () => {
      await syncPages(['/bad']);
      const page = await pageByPath('/bad');
      await api(superTok).post(`/pages/${page._id}/audits`);
      await drain();
      const issues = await M.SeoIssue.find({ publicPageId: page._id });
      const keys = issues.map((i: any) => i.ruleKey);
      for (const k of ['on.single_h1', 'on.meta_present', 'tech.canonical', 'html.lang', 'tech.broken_internal', 'html.img_alt']) assert.ok(keys.includes(k), `missing issue for ${k}`);
      assert.ok(!keys.includes('html.h1_exists'), 'alias row must not raise its own issue');
      assert.ok(!keys.some((k: string) => ['on.search_intent', 'on.eeat'].includes(k)), 'manual checks are never auto-ticketed');
      assert.equal(new Set(keys).size, keys.length);
      const h1 = issues.find((i: any) => i.ruleKey === 'on.single_h1');
      assert.equal(h1.severity, 'high'); assert.equal(h1.priority, 'P2'); assert.equal(h1.status, 'open'); assert.match(h1.key, /^SEO-\d{3}$/);
      const alias = await M.SeoCheckResult.findOne({ publicPageId: page._id, ruleKey: 'html.h1_exists' });
      assert.equal(String(alias.issueId), String(h1._id), 'alias row links to the primary rule\'s issue');
      assert.equal((await pageByPath('/bad')).openIssueCount, issues.length);
    });

    test('re-auditing the same failing page does not duplicate issues; it records another detection', async () => {
      await syncPages(['/bad']);
      const page = await pageByPath('/bad');
      for (let i = 0; i < 2; i++) { await api(superTok).post(`/pages/${page._id}/audits`); await drain(); }
      const issues = await M.SeoIssue.find({ publicPageId: page._id });
      assert.equal(new Set(issues.map((x: any) => x.ruleKey)).size, issues.length);
      assert.equal(issues.find((x: any) => x.ruleKey === 'on.single_h1').detections.length, 2);
      assert.equal(await M.SeoAuditRun.countDocuments({ publicPageId: page._id, status: 'completed' }), 2);
    });

    test('a 404 is a COMPLETED audit with a failing status check; content checks are "not checked", not failed', async () => {
      await syncPages(['/gone']);
      const page = await pageByPath('/gone');
      await api(superTok).post(`/pages/${page._id}/audits`); await drain();
      const run = await M.SeoAuditRun.findOne({ publicPageId: page._id });
      assert.equal(run.status, 'completed');
      assert.equal((await M.SeoCheckResult.findOne({ auditRunId: run._id, ruleKey: 'tech.http_status' })).status, 'fail');
      const title = await M.SeoCheckResult.findOne({ auditRunId: run._id, ruleKey: 'on.title_length' });
      assert.equal(title.status, 'not_checked'); assert.match(title.finding, /404/);
      assert.equal(await M.SeoIssue.countDocuments({ publicPageId: page._id, ruleKey: 'on.title_length' }), 0);
    });

    test('an unreachable page is a FAILED run (a fetch problem, not an SEO result), retried then reported', async () => {
      await syncPages(['/good']);
      await M.SeoSettings.updateOne({ key: 'default' }, { $set: { baseUrl: 'http://127.0.0.1:1' } }); S.clearSettingsCache();
      const page = await pageByPath('/good');
      const r = await api(superTok).post(`/pages/${page._id}/audits`);
      assert.equal(r.status, 202);
      await drain();
      const runs = await M.SeoAuditRun.find({ publicPageId: page._id }).sort({ createdAt: 1 });
      assert.equal(runs.length, 3, 'one try plus two retries');
      assert.ok(runs.every((x: any) => x.status === 'failed' && /^fetch_/.test(x.errorDetails.type)));
      assert.equal(await M.SeoCheckResult.countDocuments({ publicPageId: page._id }), 0, 'no fake SEO results from a failed fetch');
      const job = await M.SeoAuditJob.findOne({});
      assert.equal(job.status, 'failed'); assert.equal(job.items[0].attempts, 3);
      assert.equal((await pageByPath('/good')).auditStatus, 'failed');
      assert.equal((await pageByPath('/good')).latestSeoScore, null);
    });

    test('a JavaScript-only page is flagged as such and its content is not declared failed', async () => {
      await syncPages(['/shell']);
      const page = await pageByPath('/shell');
      await api(superTok).post(`/pages/${page._id}/audits`); await drain();
      const run = await M.SeoAuditRun.findOne({ publicPageId: page._id });
      assert.ok(run.limitations.some((l: string) => /JavaScript/.test(l)));
      const get = (k: string) => M.SeoCheckResult.findOne({ auditRunId: run._id, ruleKey: k });
      assert.equal((await get('tech.js_content')).status, 'fail');
      assert.equal((await get('on.single_h1')).status, 'not_checked');
      assert.equal((await get('on.content_depth')).status, 'not_checked');
      assert.equal(await M.SeoIssue.countDocuments({ publicPageId: page._id, ruleKey: 'on.single_h1' }), 0);
    });

    test('rendered mode that cannot run falls back to HTML and says so', async () => {
      await syncPages(['/good']);
      const page = await pageByPath('/good');
      await api(superTok).post(`/pages/${page._id}/audits`, { mode: 'rendered' }); await drain();
      const run = await M.SeoAuditRun.findOne({ publicPageId: page._id });
      assert.equal(run.auditMode, 'rendered'); assert.equal(run.modeUsed, 'html');
      assert.ok(run.limitations.some((l: string) => /Rendered mode was requested/.test(l)));
    });

    test('noindex and robots/redirect findings are detected on real responses', async () => {
      await syncPages(['/noindex', '/redir', '/secret/x']);
      for (const p of ['/noindex', '/redir', '/secret/x']) { await api(superTok).post(`/pages/${(await pageByPath(p))._id}/audits`); }
      await drain();
      const res = async (p: string, k: string) => M.SeoCheckResult.findOne({ publicPageId: (await pageByPath(p))._id, ruleKey: k });
      assert.equal((await res('/noindex', 'tech.robots_meta')).status, 'fail');
      assert.equal((await res('/noindex', 'tech.indexability')).status, 'fail');
      assert.equal((await res('/redir', 'tech.redirects')).status, 'pass');
      assert.match((await res('/redir', 'tech.http_status')).actualValue, /redirect/);
      assert.equal((await res('/secret/x', 'tech.robots_txt')).status, 'fail', 'robots.txt Disallow /secret');
    });

    test('link probing finds a broken internal link, and honours robots.txt for our crawler', async () => {
      await syncPages(['/bad', '/good']);
      await api(superTok).post(`/pages/${(await pageByPath('/bad'))._id}/audits`);
      await api(superTok).post(`/pages/${(await pageByPath('/good'))._id}/audits`);
      await drain();
      const broken = await M.SeoCheckResult.findOne({ publicPageId: (await pageByPath('/bad'))._id, ruleKey: 'tech.broken_internal' });
      assert.equal(broken.status, 'fail'); assert.match(broken.finding, /gone/);
      assert.ok(!hits.includes('/secret/x'), 'the crawler must not probe a path robots.txt disallows');
    });

    test('trailing-slash twins: a shared canonical is fine, a missing one is a real duplicate (the engine reads the other address\'s canonical)', async () => {
      await syncPages(['/twin', '/split']);
      for (const p of ['/twin', '/split']) await api(superTok).post(`/pages/${(await pageByPath(p))._id}/audits`);
      await drain();
      const get = async (p: string) => M.SeoCheckResult.findOne({ publicPageId: (await pageByPath(p))._id, ruleKey: 'tech.duplicate_urls' });
      const twin = await get('/twin'); const split = await get('/split');
      assert.equal(twin.status, 'pass'); assert.match(twin.finding, /both declare/);
      assert.equal(split.status, 'fail'); assert.match(split.finding, /no canonical/);
      assert.equal(await M.SeoIssue.countDocuments({ publicPageId: (await pageByPath('/twin'))._id, ruleKey: 'tech.duplicate_urls' }), 0, 'no issue for the harmless case');
      assert.equal(await M.SeoIssue.countDocuments({ publicPageId: (await pageByPath('/split'))._id, ruleKey: 'tech.duplicate_urls' }), 1);
    });

    test('duplicate titles across audited pages are caught on the second page', async () => {
      await syncPages(['/dup1', '/dup2']);
      for (const p of ['/dup1', '/dup2']) { await api(superTok).post(`/pages/${(await pageByPath(p))._id}/audits`); await drain(); }
      const r = await M.SeoCheckResult.findOne({ publicPageId: (await pageByPath('/dup2'))._id, ruleKey: 'on.unique_title' });
      assert.equal(r.status, 'fail'); assert.match(r.finding, /\/dup1/);
    });
  });

  // ── queue ──────────────────────────────────────────────────────────────────────────────────
  describe('the job queue', () => {
    test('only one active audit per page: a second request is refused and points at the running one', async () => {
      await syncPages(['/good']);
      const page = await pageByPath('/good');
      const a = await api(superTok).post(`/pages/${page._id}/audits`);
      const b = await api(superTok).post(`/pages/${page._id}/audits`);
      assert.equal(a.status, 202); assert.equal(b.status, 409); assert.equal(b.body.runId, a.body.runId);
      assert.equal(await M.SeoAuditRun.countDocuments({ publicPageId: page._id }), 1);
    });

    test('concurrent workers never run the same item twice (atomic claim)', async () => {
      const paths = ['/good', '/two', '/three', '/dup1', '/dup2', '/bad'];
      await syncPages(paths);
      const out = await api(superTok).post('/bulk', { scope: 'all' });
      assert.equal(out.status, 202); assert.equal(out.body.queued, 6);
      const claims = await Promise.all(Array.from({ length: 10 }, () => Q.claimNextItem()));
      const got = claims.filter(Boolean);
      assert.equal(got.length, 6, 'exactly the six queued items were claimed, no more');
      assert.equal(new Set(got.map((c: any) => String(c.itemId))).size, 6, 'no item claimed twice');
      assert.equal(new Set(got.map((c: any) => String(c.runId))).size, 6);
    });

    test('a bulk audit completes, finalises the job once, and notifies the requester', async () => {
      await syncPages(['/good', '/two', '/gone']);
      const out = await api(superTok).post('/bulk', { scope: 'all' });
      await drain();
      const job = await M.SeoAuditJob.findById(out.body.jobId);
      assert.equal(job.status, 'completed'); assert.ok(job.finishedAt);
      assert.equal(job.items.filter((i: any) => i.status === 'done').length, 3);
      const note = await M.SeoNotification.find({ recipientId: superId, type: 'bulk_audit_done' });
      assert.equal(note.length, 1);
      const detail = await api(superTok).get(`/jobs/${out.body.jobId}`);
      assert.equal(detail.body.job.progress, 100); assert.equal(detail.body.items.length, 3);
    });

    test('cancelling stops queued pages; retry re-queues only what failed or was cancelled', async () => {
      await syncPages(['/good', '/two', '/three']);
      const out = await api(superTok).post('/bulk', { scope: 'all' });
      const first = await Q.claimNextItem(); await Q.processClaimed(first, { sleep: async () => undefined });
      const c = await api(superTok).post(`/jobs/${out.body.jobId}/cancel`);
      assert.equal(c.status, 200);
      const job = await M.SeoAuditJob.findById(out.body.jobId);
      assert.deepEqual(job.items.map((i: any) => i.status).sort(), ['cancelled', 'cancelled', 'done']);
      assert.equal(job.status, 'completed');
      assert.equal(await M.SeoAuditRun.countDocuments({ status: 'cancelled' }), 2);
      const r = await api(superTok).post(`/jobs/${out.body.jobId}/retry`);
      assert.equal(r.status, 202); assert.equal(r.body.retried, 2);
      await drain();
      assert.equal((await M.SeoAuditJob.findById(out.body.jobId)).items.filter((i: any) => i.status === 'done').length, 3);
    });

    test('an item stuck "running" after a crash is recovered and re-queued', async () => {
      await syncPages(['/good']);
      const out = await api(superTok).post('/bulk', { scope: 'all' });
      await Q.claimNextItem(new Date(Date.now() - 30 * 60_000)); // claimed 30 minutes ago by a worker that then died
      assert.equal(await Q.recoverStaleItems(), 1);
      const job = await M.SeoAuditJob.findById(out.body.jobId);
      assert.equal(job.items[0].status, 'queued');
      assert.equal((await M.SeoAuditRun.findById(job.items[0].runId)).status, 'queued');
      await drain();
      assert.equal((await M.SeoAuditJob.findById(out.body.jobId)).status, 'completed');
    });

    test('the database itself refuses a second active run for a page, and allows another once the first has finished', async () => {
      await syncPages(['/good']);
      const page = await pageByPath('/good');
      const mk = () => M.SeoAuditRun.create({ publicPageId: page._id, url: base + '/good', status: 'queued' });
      const first = await mk();
      await assert.rejects(mk, (e: any) => e?.code === 11000, 'a second active run must violate the unique index');
      await M.SeoAuditRun.updateOne({ _id: first._id }, { $set: { status: 'completed', isActive: false } });
      await assert.doesNotReject(mk);
    });

    test('the database itself refuses a second open issue for the same page and check, and allows a new one after the first is closed', async () => {
      await syncPages(['/good']);
      const page = await pageByPath('/good');
      const mk = (n: number) => M.SeoIssue.create({ number: n, key: `SEO-9${n}`, publicPageId: page._id, ruleKey: 'tech.canonical', category: 'technical', title: 'x' });
      const a = await mk(1);
      assert.equal(a.isOpen, true);
      await assert.rejects(() => mk(2), (e: any) => e?.code === 11000);
      a.status = 'verified'; await a.save();           // the save hook clears the flag
      assert.equal((await M.SeoIssue.findById(a._id)).isOpen, false);
      await assert.doesNotReject(() => mk(3));
      const reopened = await M.SeoIssue.findById(a._id); reopened.status = 'reopened';
      await assert.rejects(() => reopened.save(), (e: any) => e?.code === 11000, 'reopening cannot create a second open issue for the same check');
    });

    test('startup repairs records written before the flags existed, and the indexes build cleanly', async () => {
      await syncPages(['/good', '/two']);
      const [g, t] = [await pageByPath('/good'), await pageByPath('/two')];
      await M.SeoAuditRun.collection.insertMany([
        { publicPageId: g._id, url: 'x', status: 'running', queuedAt: new Date(), limitations: [], verifyIssueIds: [] },
        { publicPageId: g._id, url: 'x', status: 'completed', queuedAt: new Date(), limitations: [], verifyIssueIds: [] },
        { publicPageId: t._id, url: 'x', status: 'queued', queuedAt: new Date(), limitations: [], verifyIssueIds: [] },
      ]);
      await M.SeoIssue.collection.insertMany([
        { number: 71, key: 'SEO-71', publicPageId: g._id, ruleKey: 'a', category: 'technical', title: 't', status: 'in_progress', severity: 'low', priority: 'P4', detections: [], recurrenceCount: 0, createdVia: 'audit' },
        { number: 72, key: 'SEO-72', publicPageId: g._id, ruleKey: 'b', category: 'technical', title: 't', status: 'verified', severity: 'low', priority: 'P4', detections: [], recurrenceCount: 0, createdVia: 'audit' },
      ]);
      await require('../src/jobs/seoAudit').ensureSeoIndexes();
      const runs = await M.SeoAuditRun.find({}).sort({ status: 1 }).lean();
      assert.deepEqual(runs.map((r: any) => [r.status, r.isActive]).sort(), [['completed', false], ['queued', true], ['running', true]].sort());
      assert.deepEqual((await M.SeoIssue.find({}).sort({ number: 1 }).lean()).map((i: any) => i.isOpen), [true, false]);
      const names = (await M.SeoAuditRun.collection.indexes()).map((i: any) => i.name);
      assert.ok(names.includes('one_active_run_per_page_v2') && !names.includes('one_active_run_per_page'));
      assert.ok((await M.SeoIssue.collection.indexes()).some((i: any) => i.name === 'one_open_issue_per_page_rule_v2'));
    });

    test('inactive or audit-disabled pages are skipped with a reason', async () => {
      await syncPages(['/good', '/two']);
      await M.SeoPage.updateOne({ path: '/two' }, { $set: { seoAuditEnabled: false } });
      const out = await api(superTok).post('/bulk', { scope: 'pages', pageIds: [String((await pageByPath('/two'))._id)] });
      assert.equal(out.status, 400); // nothing auditable in that selection
    });
  });

  // ── issue workflow through the real API, with real permission checks ────────────────────────
  describe('developer workflow', () => {
    let dev: any; let other: any; let mgr: any; let viewer: any; let pageId = ''; let issue: any;
    beforeEach(async () => {
      dev = await staffTok('Dev One', { seoFixes: { read: true, write: true } });
      other = await staffTok('Dev Two', { seoFixes: { read: true, write: true } });
      mgr = await staffTok('Manager', { seoAudit: { read: true, write: true, update: true } });
      viewer = await staffTok('Viewer', { seoAudit: { read: true } });
      await syncPages(['/bad']);
      pageId = String((await pageByPath('/bad'))._id);
      await api(superTok).post(`/pages/${pageId}/audits`); await drain();
      issue = await M.SeoIssue.findOne({ publicPageId: pageId, ruleKey: 'on.single_h1' });
    });

    test('permissions are enforced on the server for every role', async () => {
      const nobody = await staffTok('Nobody', {});
      assert.equal((await api(nobody.tok).get('/overview')).status, 403);
      assert.equal((await api(viewer.tok).get('/overview')).status, 200);
      assert.equal((await api(viewer.tok).post(`/pages/${pageId}/audits`)).status, 403, 'read-only cannot run audits');
      assert.equal((await api(mgr.tok).post(`/pages/${pageId}/audits`)).status, 202);
      assert.equal((await api(viewer.tok).post('/bulk', { scope: 'all' })).status, 403);
      assert.equal((await api(dev.tok).get('/overview')).status, 403, 'a developer has no site-wide dashboard');
      assert.equal((await api(dev.tok).get('/pages')).status, 403);
      assert.equal((await api(dev.tok).patch('/settings', { concurrency: 3 })).status, 403);
      assert.equal((await api('not-a-token').get('/overview')).status, 401);
      await drain();
    });

    test('a developer sees only issues assigned to them, and unassigned/others\' issues look like they do not exist', async () => {
      assert.equal((await api(dev.tok).get('/issues')).body.total, 0);
      assert.equal((await api(dev.tok).get(`/issues/${issue._id}`)).status, 404);
      const a = await api(mgr.tok).post(`/issues/${issue._id}/assign`, { assignedTo: dev.id, dueDate: '2030-01-01' });
      assert.equal(a.status, 200); assert.equal(a.body.issue.status, 'assigned');
      const list = await api(dev.tok).get('/issues');
      assert.equal(list.body.total, 1); assert.equal(list.body.issues[0].key, issue.key);
      assert.equal((await api(dev.tok).get(`/issues?assignedTo=unassigned`)).body.total, 0, 'filters cannot widen a developer\'s scope');
      assert.equal((await api(dev.tok).get(`/issues?assignedTo=${other.id}`)).body.total, 0, 'nor can asking for someone else\'s issues');
      assert.equal((await api(dev.tok).get(`/issues?assignedTo=${dev.id}`)).body.total, 1);
      assert.equal((await api(other.tok).get(`/issues/${issue._id}`)).status, 404);
      assert.equal((await api(other.tok).post(`/issues/${issue._id}/comments`, { comment: 'hi' })).status, 404);
      const n = await M.SeoNotification.find({ recipientId: dev.id, type: 'issue_assigned' });
      assert.equal(n.length, 1);
    });

    test('a developer cannot assign, verify, approve, reject, reopen, or mark won\'t fix', async () => {
      await api(mgr.tok).post(`/issues/${issue._id}/assign`, { assignedTo: dev.id });
      const d = api(dev.tok);
      assert.equal((await d.post(`/issues/${issue._id}/assign`, { assignedTo: dev.id })).status, 403);
      assert.equal((await d.post(`/issues/${issue._id}/verify`)).status, 403);
      assert.equal((await d.post(`/issues/${issue._id}/approve-manual`, { notes: 'looks good to me ok' })).status, 403);
      assert.equal((await d.post(`/issues/${issue._id}/reject`, { reason: 'because' })).status, 403);
      assert.equal((await d.post(`/issues/${issue._id}/reopen`, { reason: 'because' })).status, 403);
      assert.equal((await d.post(`/issues/${issue._id}/status`, { status: 'wont_fix', note: 'nope nope' })).status, 403);
      assert.equal((await d.post(`/issues/${issue._id}/status`, { status: 'verified' })).status, 400, 'verified can never be set directly');
      assert.equal((await d.patch(`/issues/${issue._id}`, { priority: 'P4' })).status, 403);
      assert.equal((await M.SeoIssue.findById(issue._id)).status, 'assigned');
    });

    test('full cycle: start → submit → failed re-scan returns it → fix → submit → verified by the re-scan, with an audit trail', async () => {
      await api(mgr.tok).post(`/issues/${issue._id}/assign`, { assignedTo: dev.id });
      const d = api(dev.tok);
      assert.equal((await d.post(`/issues/${issue._id}/status`, { status: 'in_progress' })).status, 200);
      assert.equal((await d.post(`/issues/${issue._id}/submit-review`, {})).status, 400, 'needs a note or evidence');
      assert.equal((await d.post(`/issues/${issue._id}/evidence`, { type: 'url', url: 'javascript:alert(1)' })).status, 400);
      assert.equal((await d.post(`/issues/${issue._id}/evidence`, { type: 'pull_request', url: 'https://github.com/x/y/pull/1', description: 'Fix H1' })).status, 201);
      const sub = await d.post(`/issues/${issue._id}/submit-review`, { notes: 'Merged the heading fix' });
      assert.equal(sub.status, 200); assert.equal(sub.body.verification, 'queued'); assert.equal(sub.body.issue.status, 'ready_for_review');
      await drain(); // re-scan: the page is still broken
      let cur = await M.SeoIssue.findById(issue._id);
      assert.equal(cur.status, 'in_progress', 'the fixed claim did not survive the re-scan');
      assert.match(cur.rejectionReason, /still/);
      assert.equal((await M.SeoVerificationLog.find({ issueId: issue._id, verificationResult: 'failed' })).length, 1);
      assert.equal((await M.SeoNotification.find({ recipientId: dev.id, type: 'fix_rejected' })).length, 1);

      state.fixed = true; // the developer really fixes the page
      assert.equal((await d.post(`/issues/${issue._id}/submit-review`, { notes: 'Now actually fixed' })).status, 200);
      await drain();
      cur = await M.SeoIssue.findById(issue._id);
      assert.equal(cur.status, 'verified'); assert.ok(cur.verifiedAt); assert.ok(cur.verificationAuditRunId);
      assert.equal((await M.SeoVerificationLog.find({ issueId: issue._id, verificationResult: 'passed' })).length, 1);
      const detail = await d.get(`/issues/${issue._id}`);
      assert.ok(detail.body.comments.length >= 4 && detail.body.evidence.length === 1 && detail.body.verification.length === 2);
      assert.equal((await pageByPath('/bad')).verifiedIssueCount >= 1, true);
      const acts = await M.SeoActivity.find({ entityId: String(issue._id) });
      assert.ok(acts.some((a: any) => a.action === 'issue.submitted'));
    });

    test('a verified issue that fails again later is REOPENED, not duplicated', async () => {
      await api(mgr.tok).post(`/issues/${issue._id}/assign`, { assignedTo: dev.id });
      state.fixed = true;
      await api(dev.tok).post(`/issues/${issue._id}/status`, { status: 'in_progress' });
      await api(dev.tok).post(`/issues/${issue._id}/submit-review`, { notes: 'fixed the heading' });
      await drain();
      assert.equal((await M.SeoIssue.findById(issue._id)).status, 'verified');
      state.fixed = false; // regression
      await api(mgr.tok).post(`/pages/${pageId}/audits`); await drain();
      const all = await M.SeoIssue.find({ publicPageId: pageId, ruleKey: 'on.single_h1' });
      assert.equal(all.length, 1);
      assert.equal(all[0].status, 'reopened'); assert.equal(all[0].recurrenceCount, 1); assert.equal(all[0].verifiedAt, undefined);
    });

    test('automated issues cannot be approved by hand; manual-check issues need a reviewer and evidence', async () => {
      await api(mgr.tok).post(`/issues/${issue._id}/assign`, { assignedTo: dev.id });
      await api(dev.tok).post(`/issues/${issue._id}/status`, { status: 'in_progress' });
      await api(dev.tok).post(`/issues/${issue._id}/submit-review`, { notes: 'claimed fixed' });
      await M.SeoAuditRun.deleteMany({ status: 'queued' }); await M.SeoAuditJob.deleteMany({});
      const bad = await api(mgr.tok).post(`/issues/${issue._id}/approve-manual`, { notes: 'trust me, it is fine' });
      assert.equal(bad.status, 400); assert.match(bad.body.message, /re-scan/);

      // a manual check, raised from a manual-review row by a person
      const run = await M.SeoAuditRun.findOne({ publicPageId: pageId, status: 'completed' });
      const manual = await M.SeoCheckResult.findOne({ auditRunId: run._id, ruleKey: 'on.search_intent' });
      assert.equal(manual.status, 'manual_review');
      assert.equal((await api(viewer.tok).post('/issues', { resultId: String(manual._id) })).status, 403);
      const made = await api(mgr.tok).post('/issues', { resultId: String(manual._id), assignedTo: dev.id });
      assert.equal(made.status, 201);
      assert.equal((await api(mgr.tok).post('/issues', { resultId: String(manual._id) })).status, 409, 'no duplicate open issue');
      const mid = made.body.issue.id;
      await api(dev.tok).post(`/issues/${mid}/status`, { status: 'in_progress' });
      const sub = await api(dev.tok).post(`/issues/${mid}/submit-review`, { notes: 'Rewrote intro to match intent' });
      assert.equal(sub.body.verification, 'manual');
      assert.equal((await api(mgr.tok).post(`/issues/${mid}/approve-manual`, { notes: 'short' })).status, 400, 'needs evidence or a real note');
      await api(dev.tok).post(`/issues/${mid}/evidence`, { type: 'note', description: 'Compared against the top three results' });
      const ok = await api(mgr.tok).post(`/issues/${mid}/approve-manual`, { notes: 'Reviewed the new introduction' });
      assert.equal(ok.status, 200); assert.equal(ok.body.issue.status, 'verified');
      const log = await M.SeoVerificationLog.findOne({ issueId: mid });
      assert.equal(log.method, 'manual'); assert.equal(log.verificationResult, 'manual_approved');
    });

    test('rejecting a fix needs a reason, notifies the developer, and can be reopened later', async () => {
      await api(mgr.tok).post(`/issues/${issue._id}/assign`, { assignedTo: dev.id });
      await api(dev.tok).post(`/issues/${issue._id}/status`, { status: 'in_progress' });
      await api(dev.tok).post(`/issues/${issue._id}/submit-review`, { notes: 'Fixed the duplicate heading' }); await M.SeoAuditRun.deleteMany({ status: 'queued' }); await M.SeoAuditJob.deleteMany({});
      assert.equal((await api(mgr.tok).post(`/issues/${issue._id}/reject`, { reason: 'no' })).status, 400);
      assert.equal((await api(mgr.tok).post(`/issues/${issue._id}/reject`, { reason: 'The second H1 is still there' })).status, 200);
      const cur = await M.SeoIssue.findById(issue._id);
      assert.equal(cur.status, 'rejected'); assert.match(cur.rejectionReason, /second H1/);
      assert.equal((await M.SeoNotification.find({ recipientId: dev.id, type: 'fix_rejected' })).length, 1);
      assert.equal((await api(dev.tok).post(`/issues/${issue._id}/status`, { status: 'in_progress' })).status, 200, 'the developer can resume');
    });

    test('overdue issues are found by the reminder job, once', async () => {
      await api(mgr.tok).post(`/issues/${issue._id}/assign`, { assignedTo: dev.id, dueDate: new Date(Date.now() - 86400000).toISOString() });
      const a = await I.notifyDueIssues(48); const b = await I.notifyDueIssues(48);
      assert.equal(a.overdue, 1); assert.equal(b.overdue, 0);
      assert.equal((await M.SeoNotification.find({ recipientId: dev.id, type: 'issue_overdue' })).length, 1);
      const d = await api(dev.tok).get('/issues/dashboard');
      assert.equal(d.body.counts.overdue, 1); assert.equal(d.body.scope, 'assigned');
    });

    test('exports honour the caller\'s scope and neutralise spreadsheet formulas', async () => {
      await api(mgr.tok).post(`/issues/${issue._id}/assign`, { assignedTo: dev.id });
      await M.SeoPage.updateOne({ _id: pageId }, { $set: { title: '=HYPERLINK("http://evil","x")' } });
      const mine = await api(dev.tok).get('/reports/export?type=issues');
      assert.equal(mine.status, 200); assert.match(mine.headers['content-type'], /text\/csv/);
      assert.equal(mine.text.trim().split('\r\n').length, 2, 'header + only the one issue assigned to this developer');
      assert.ok(mine.text.includes(`"'=HYPERLINK`), 'formula defused');
      assert.equal((await api(dev.tok).get('/reports/export?type=pages')).status, 403);
      const all = await api(viewer.tok).get('/reports/export?type=issues');
      assert.ok(all.text.trim().split('\r\n').length > 3);
      assert.equal((await api(viewer.tok).get('/reports/export?type=bogus')).status, 400);
    });
  });

  // ── settings, templates, schedules, sync ───────────────────────────────────────────────────
  describe('configuration', () => {
    test('editing a rule changes what the next audit does, bumps the checklist version, and is logged', async () => {
      await syncPages(['/good']);
      const page = await pageByPath('/good');
      await api(superTok).post(`/pages/${page._id}/audits`); await drain();
      const v1 = (await M.SeoAuditRun.findOne({ publicPageId: page._id })).templateVersion;
      const rule = await M.SeoChecklistRule.findOne({ ruleKey: 'on.title_length' });
      const up = await api(superTok).patch(`/rules/${rule._id}`, { isEnabled: false, severity: 'low' });
      assert.equal(up.status, 200); assert.ok(up.body.templateVersion > v1);
      assert.equal((await M.SeoActivity.find({ action: 'rule.updated' })).length, 1);
      await api(superTok).post(`/pages/${page._id}/audits`); await drain();
      const runs = await M.SeoAuditRun.find({ publicPageId: page._id }).sort({ createdAt: 1 });
      assert.equal(runs[1].templateVersion, up.body.templateVersion);
      assert.equal(await M.SeoCheckResult.countDocuments({ auditRunId: runs[1]._id }), 109, 'the disabled rule is gone from the new run');
      assert.equal(await M.SeoCheckResult.countDocuments({ auditRunId: runs[0]._id }), 110, 'the old run is untouched');
      const cmp = await api(superTok).get(`/pages/${page._id}/compare?from=${runs[0]._id}&to=${runs[1]._id}`);
      assert.equal(cmp.body.templateChanged, true); assert.equal(cmp.body.comparable, false);
    });

    test('a custom selector check runs against the page; built-in checks cannot be deleted', async () => {
      const made = await api(superTok).post('/rules', { name: 'Has a pricing link', category: 'links', method: 'automated', severity: 'medium', config: { selector: 'a[href="/pricing"]', op: 'exists' } });
      assert.equal(made.status, 201);
      await syncPages(['/good']);
      const page = await pageByPath('/good');
      await api(superTok).post(`/pages/${page._id}/audits`); await drain();
      const r = await M.SeoCheckResult.findOne({ publicPageId: page._id, ruleKey: made.body.rule.key });
      assert.equal(r.status, 'fail'); assert.equal(await M.SeoIssue.countDocuments({ publicPageId: page._id, ruleKey: made.body.rule.key }), 1);
      assert.equal((await api(superTok).post('/rules', { name: 'x', category: 'links', method: 'automated', config: {} })).status, 400);
      const builtin = await M.SeoChecklistRule.findOne({ ruleKey: 'tech.canonical' });
      assert.equal((await api(superTok).del(`/rules/${builtin._id}`)).status, 400);
      assert.equal((await api(superTok).del(`/rules/${made.body.rule.id}`)).status, 200);
    });

    test('settings: validated, clamped, never reveal keys; test-connection reaches the fixture site', async () => {
      const bad = await api(superTok).patch('/settings', { baseUrl: 'https://user:pw@x.com' });
      assert.equal(bad.status, 400);
      const ok = await api(superTok).patch('/settings', { concurrency: 50 });
      assert.equal(ok.body.settings.concurrency, 5);
      assert.ok(!JSON.stringify(ok.body).toLowerCase().includes('api_key') || ok.body.integrations.pagespeed.configured !== undefined);
      assert.ok(!('apiKey' in ok.body.integrations.pagespeed));
      const t = await api(superTok).post('/settings/test');
      assert.equal(t.body.ok, false, 'the fixture has no "/" route (404), and the test says so');
      assert.equal(t.body.status, 404);
    });

    test('a raw Google quota error saved in the database earlier is shown in plain language by the settings API (no project number, no key)', async () => {
      await M.SeoSettings.updateOne({ key: 'default' }, { $set: { 'integrations.pagespeed.lastError': "Quota exceeded for quota metric 'Queries' and limit 'Queries per day' of service 'pagespeedonline.googleapis.com' for consumer 'project_number:583797351490'.", 'integrations.pagespeed.lastErrorAt': new Date() } });
      S.clearSettingsCache();
      const r = await api(superTok).get('/settings');
      assert.equal(r.status, 200);
      const msg = r.body.integrations.pagespeed.lastError;
      assert.match(msg, /PAGESPEED_API_KEY/); assert.doesNotMatch(msg, /project_number|googleapis/);
      assert.ok(!JSON.stringify(r.body).includes('583797351490'));
    });

    test('page sync is idempotent and rejects patterns; blogs and glossary are mirrored from their own collections', async () => {
      const BlogPost = require('../src/models/BlogPost').default;
      const author = new mongoose.Types.ObjectId();
      await BlogPost.create({ title: 'Live Post', slug: 'live-post', content: '<p>x</p>', author, createdBy: superId, status: 'published' });
      await BlogPost.create({ title: 'Draft Post', slug: 'draft-post', content: '<p>x</p>', author, createdBy: superId, status: 'draft' });
      const a = await api(superTok).post('/pages/sync', { pages: [{ path: '/pricing', title: 'Pricing' }, { path: '/blog/:slug', title: 'pattern' }, { path: '/../etc', title: 'x' }] });
      assert.equal(a.status, 200); assert.equal(a.body.static.created, 1); assert.equal(a.body.rejected.length, 2);
      assert.equal(a.body.content.blog.created, 1);
      const b = await api(superTok).post('/pages/sync', { pages: [{ path: '/pricing', title: 'Pricing' }] });
      assert.equal(b.body.static.created, 0); assert.equal(b.body.content.blog.created, 0);
      assert.ok(await pageByPath('/blog/live-post')); assert.equal(await pageByPath('/blog/draft-post'), null);
      assert.equal((await api(superTok).post('/pages/resolve', { path: '/blog/draft-post' })).status, 404);
      await BlogPost.updateOne({ slug: 'live-post' }, { $set: { status: 'draft' } });
      const c = await api(superTok).post('/pages/sync', { pages: [] });
      assert.equal(c.body.content.blog.deactivated, 1);
      assert.equal((await pageByPath('/blog/live-post')).isActive, false);
      await BlogPost.deleteMany({});
    });

    test('schedules: next run is in the future; a due schedule fires exactly once even if two instances race', async () => {
      await syncPages(['/good', '/two']);
      const bad = await api(superTok).post('/schedules', { name: 'Bad', frequency: 'weekly', scope: 'all', hour: 99 });
      assert.equal(bad.status, 400);
      const made = await api(superTok).post('/schedules', { name: 'Nightly', frequency: 'custom', intervalDays: 1, hour: 2, timezone: 'Asia/Kolkata', scope: 'all' });
      assert.equal(made.status, 201); assert.ok(new Date(made.body.schedule.nextRunAt) > new Date());
      await M.SeoAuditSchedule.updateOne({ _id: made.body.schedule.id }, { $set: { nextRunAt: new Date(Date.now() - 1000) } });
      const [a, b] = await Promise.all([Q.runDueSchedules(), Q.runDueSchedules()]);
      assert.equal(a + b, 1, 'only one of two racing instances starts the schedule');
      assert.equal(await M.SeoAuditJob.countDocuments({ type: 'scheduled' }), 1);
      const s = await M.SeoAuditSchedule.findById(made.body.schedule.id);
      assert.ok(s.nextRunAt > new Date()); assert.equal(s.runCount, 1);
      await drain();
      assert.equal((await M.SeoNotification.find({ recipientId: superId, type: 'scheduled_audit_done' })).length, 1);
      await api(superTok).patch(`/schedules/${made.body.schedule.id}`, { isEnabled: false });
      await M.SeoAuditSchedule.updateOne({ _id: made.body.schedule.id }, { $set: { nextRunAt: new Date(Date.now() - 1000) } });
      assert.equal(await Q.runDueSchedules(), 0, 'a disabled schedule never fires');
    });
  });

  // ── safe fetching ──────────────────────────────────────────────────────────────────────────
  describe('safe fetch against a live server', () => {
    const f = (path: string, o: any = {}) => SSRF.safeFetch(base + path, { allowedHosts: [new URL(base).hostname], timeoutMs: 1500, ...o });
    test('follows allowed redirects and records the hops', async () => {
      const r = await f('/redir'); assert.equal(r.status, 200); assert.equal(r.redirects.length, 1); assert.ok(r.finalUrl.endsWith('/good'));
    });
    test('detects redirect loops', async () => { const r = await f('/loop-a'); assert.equal(r.ok, false); assert.equal(r.error.type, 'redirect_loop'); });
    test('refuses to follow a redirect to a host outside the audited domains', async () => {
      const r = await f('/offsite'); assert.equal(r.ok, false); assert.equal(r.error.type, 'redirect_blocked'); assert.equal(r.status, 302);
    });
    test('caps the size it will read instead of buffering an unbounded body', async () => {
      const r = await f('/big', { maxBytes: 10_000 }); assert.equal(r.ok, true); assert.equal(r.truncated, true); assert.ok(r.body.length <= 10_000);
    });
    test('gives up on a slow server with a timeout error rather than hanging', async () => {
      state.delayMs = 3000; const r = await f('/slow', { timeoutMs: 400 }); assert.equal(r.ok, false); assert.equal(r.error.type, 'timeout');
    });
    test('refuses hosts that are not on the allow-list, and non-http schemes', async () => {
      assert.equal((await SSRF.safeFetch('http://example.org/', { allowedHosts: ['127.0.0.1'] })).error.type, 'blocked');
      assert.equal((await SSRF.safeFetch('file:///etc/passwd')).ok, false);
    });
    test('in production mode a private address is refused even if the dev switch is set', async () => {
      const prev = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
      try { const r = await SSRF.safeFetch(base + '/good'); assert.equal(r.ok, false); assert.equal(r.error.type, 'blocked'); } finally { process.env.NODE_ENV = prev; }
    });
  });
});
