/**
 * Marketing API through the REAL app (src/app.ts) — so the route mounts, raw-body webhook mount, rate limits,
 * blockMongoOperators, auth and permission middleware are exactly what production serves. Owners, members and the
 * superadmin come from the shared factories; the database is the Jest integration project's (wiped per test).
 */
import assert from 'node:assert/strict';
import crypto from 'crypto';
import request from 'supertest';
import app from '../../src/app';
import TeamMember from '../../src/models/TeamMember';
import MarketingPublishingJob from '../../src/models/MarketingPublishingJob';
import MarketingOAuthState from '../../src/models/MarketingOAuthState';
import { processDueJobs } from '../../src/services/marketing/publishingWorker';
import { swaggerSpec } from '../../src/config/swagger';
import { createOwner, createMember, createSuperAdmin, READ_ONLY } from '../helpers/factories';

Object.assign(process.env, { TOKEN_ENCRYPTION_KEY: 't'.repeat(40), META_APP_ID: 'APP', META_APP_SECRET: 'appsecret', META_WEBHOOK_VERIFY_TOKEN: 'verify', APP_BASE_URL: 'https://app.example.com', API_BASE_URL: 'https://api.example.com' });

type Call = { method?: string; token?: string; body?: any; headers?: Record<string, string>; raw?: Buffer };
const api = async (path: string, o: Call = {}) => {
  const method = (o.method ?? (o.body !== undefined || o.raw ? 'POST' : 'GET')).toLowerCase();
  let r: any = (request(app) as any)[method](path);
  if (o.token) r = r.set('Authorization', `Bearer ${o.token}`);
  for (const [k, v] of Object.entries(o.headers ?? {})) r = r.set(k, v);
  // A string, not a Buffer: with a JSON content type superagent would JSON-stringify a Buffer object and the bytes (and so
  // the HMAC) would no longer be the ones that were signed. Real providers send the raw bytes.
  if (o.raw) r = r.set('Content-Type', o.headers?.['content-type'] ?? 'application/json').send(o.raw.toString('utf8'));
  else if (o.body !== undefined) r = r.send(o.body);
  const res = await r;
  const isJson = /json/.test(String(res.headers['content-type'] ?? ''));
  return { status: res.status as number, json: isJson ? res.body : null, text: res.text as string, headers: { get: (n: string) => (res.headers[n.toLowerCase()] as string | undefined) ?? null } };
};
const future = (m = 30) => new Date(Date.now() + m * 60_000).toISOString();
const sandbox = async (token: string) => (await api('/api/v1/marketing/connections/sandbox/oauth/start', { token, method: 'POST', body: {} })).json.data.connections[0].id as string;

it('auth: no token → 401; a superadmin has no workspace → 403; the envelope and request id are on every answer', async () => {
  assert.equal((await api('/api/v1/marketing/overview')).status, 401);
  const sa = await createSuperAdmin();
  assert.equal((await api('/api/v1/marketing/overview', { token: sa.token })).status, 403);
  const o = await createOwner();
  const r = await api('/api/v1/marketing/capabilities', { token: o.token, headers: { 'x-request-id': 'req_my_trace_001' } });
  assert.equal(r.status, 200); assert.equal(r.headers.get('x-request-id'), 'req_my_trace_001');
  assert.equal(r.json.meta.requestId, 'req_my_trace_001'); assert.ok('nextCursor' in r.json.meta); assert.ok(Array.isArray(r.json.data.capabilities));
  assert.equal(r.json.data.features.sandbox, true); assert.equal(r.json.data.features.webhooks, true);
  const bad = await api('/api/v1/marketing/posts', { token: o.token, body: { title: '', targets: [] } });
  assert.equal(bad.status, 400); assert.equal(bad.json.error.code, 'VALIDATION_ERROR'); assert.ok(bad.json.error.requestId); assert.equal(typeof bad.json.error.message, 'string');
  assert.ok(!/stack|at \w+ \(/.test(bad.text), 'no stack traces');
  assert.equal((await api('/api/v1/marketing/posts/not-an-id', { token: o.token })).json.error.code, 'RESOURCE_NOT_FOUND');
});

it('MongoDB operator keys are refused by the app-wide guard before they reach a Marketing handler', async () => {
  const o = await createOwner();
  const r = await api('/api/v1/marketing/audiences/preview', { token: o.token, body: { type: 'dynamic', filter: { match: 'all', rules: [{ field: 'source', op: 'eq', value: { $ne: null } }] } } });
  assert.equal(r.status, 400);
});

it('end to end: connect → draft → approval gate → approve → schedule (idempotent) → worker → published → queue', async () => {
  const o = await createOwner(); const tok = o.token;
  const conn = await api('/api/v1/marketing/connections/sandbox/oauth/start', { token: tok, method: 'POST', body: {} });
  assert.equal(conn.status, 201); const cid = conn.json.data.connections[0].id;
  assert.ok(!/cipher|accessToken|refreshToken|"token"/i.test(JSON.stringify((await api('/api/v1/marketing/connections', { token: tok })).json)), 'no credential ever leaves the server');
  const created = await api('/api/v1/marketing/posts', { token: tok, body: { title: 'Launch', contentType: 'text', targets: [{ connectionId: cid, caption: 'We have launched! https://example.com/p?x=1', hashtags: ['launch'] }], utm: { enabled: true, campaign: 'Launch' } } });
  assert.equal(created.status, 201); const pid = created.json.data.id; assert.equal(created.json.data.status, 'draft'); assert.equal(created.json.data.sandbox, true);
  assert.equal((await api(`/api/v1/marketing/posts/${pid}/validate`, { token: tok, method: 'POST' })).json.data.valid, true);
  assert.equal((await api(`/api/v1/marketing/posts/${pid}/schedule`, { token: tok, body: { scheduledAt: future() }, headers: { 'idempotency-key': 'sched-key-0001' } })).json.error.code, 'APPROVAL_REQUIRED');
  assert.equal((await api(`/api/v1/marketing/posts/${pid}/approval-request`, { token: tok, method: 'POST' })).json.data.status, 'pending_approval');
  assert.equal((await api(`/api/v1/marketing/posts/${pid}/approve`, { token: tok, method: 'POST' })).json.data.status, 'approved');
  const noKey = await api(`/api/v1/marketing/posts/${pid}/schedule`, { token: tok, body: { scheduledAt: future() } });
  assert.equal(noKey.status, 400); assert.match(noKey.json.error.message, /Idempotency-Key/);
  const body = { scheduledAt: future(), timezone: 'Asia/Kolkata' };
  const s1 = await api(`/api/v1/marketing/posts/${pid}/schedule`, { token: tok, body, headers: { 'idempotency-key': 'sched-key-0002' } });
  assert.equal(s1.status, 202); assert.equal(s1.json.data.status, 'scheduled');
  const s2 = await api(`/api/v1/marketing/posts/${pid}/schedule`, { token: tok, body, headers: { 'idempotency-key': 'sched-key-0002' } });
  assert.equal(s2.headers.get('idempotent-replay'), 'true'); assert.deepEqual(s2.json.data, s1.json.data);
  assert.equal(await MarketingPublishingJob.countDocuments({ postId: pid }), 1, 'replay did not enqueue twice');
  assert.equal((await api(`/api/v1/marketing/posts/${pid}/schedule`, { token: tok, body: { scheduledAt: future(99) }, headers: { 'idempotency-key': 'sched-key-0002' } })).json.error.code, 'IDEMPOTENCY_KEY_REUSED');
  await MarketingPublishingJob.updateMany({ postId: pid }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
  await processDueJobs();
  const done = await api(`/api/v1/marketing/posts/${pid}`, { token: tok });
  assert.equal(done.json.data.status, 'published'); assert.match(done.json.data.targets[0].providerPostId, /^sandbox_/); assert.ok(done.json.data.history.length >= 4);
  const q = await api('/api/v1/marketing/publishing-queue?status=published', { token: tok }); assert.equal(q.json.meta.counts.published, 1); assert.equal(q.json.data.length, 1);
  const cal = await api(`/api/v1/marketing/calendar?from=${new Date(Date.now() - 864e5).toISOString()}&to=${future(60 * 24 * 30)}`, { token: tok }); assert.equal(cal.json.data.length, 1);
  assert.equal((await api(`/api/v1/marketing/posts/${pid}/cancel`, { token: tok, method: 'POST' })).json.error.code, 'POST_ALREADY_PUBLISHED');
  const audit = await api('/api/v1/marketing/audit-events', { token: tok }); assert.ok(audit.json.data.some((e: any) => e.action === 'post.published') && audit.json.data.some((e: any) => e.action === 'post.scheduled'));
  // a collision is a warning, never a block
  const mk = async (title: string) => { const p = await api('/api/v1/marketing/posts', { token: tok, body: { title, contentType: 'text', targets: [{ connectionId: cid, caption: `${title} body` }] } }); const id = p.json.data.id; await api(`/api/v1/marketing/posts/${id}/approval-request`, { token: tok, method: 'POST' }); await api(`/api/v1/marketing/posts/${id}/approve`, { token: tok, method: 'POST' }); return id; };
  const p2 = await mk('B'); const when = future(300);
  await api(`/api/v1/marketing/posts/${p2}/schedule`, { token: tok, body: { scheduledAt: when }, headers: { 'idempotency-key': 'sched-key-0003' } });
  const p3 = await mk('C');
  const s3 = await api(`/api/v1/marketing/posts/${p3}/schedule`, { token: tok, body: { scheduledAt: future(600) }, headers: { 'idempotency-key': 'sched-key-0004' } });
  const moved = await api(`/api/v1/marketing/posts/${p3}`, { token: tok, method: 'PATCH', body: { scheduledAt: new Date(new Date(when).getTime() + 120_000).toISOString() }, headers: { 'if-match': String(s3.json.data.version) } });
  assert.equal(moved.status, 200); assert.equal(moved.json.meta.warnings.length, 1);
  assert.equal((await api(`/api/v1/marketing/posts/${p3}`, { token: tok, method: 'PATCH', body: { title: 'stale' }, headers: { 'if-match': '1' } })).json.error.code, 'VERSION_CONFLICT');
});

it('permissions: module + action are enforced per route; owner and Admin always pass', async () => {
  const o = await createOwner();
  const m = await createMember(o, { permissions: { marketing: READ_ONLY } });
  assert.equal((await api('/api/v1/marketing/posts', { token: m.token })).status, 200, 'read granted');
  const w = await api('/api/v1/marketing/posts', { token: m.token, body: { title: 'x', targets: [] } });
  assert.equal(w.status, 403); assert.match(String(w.json.message ?? w.json.error?.message), /marketing/i);
  for (const path of ['/conversations', '/whatsapp/templates', '/automations', '/ai/usage', '/audit-events', '/integrations/health']) assert.equal((await api(`/api/v1/marketing${path}`, { token: m.token })).status, 403, `${path} needs its own module`);
  assert.equal((await api('/api/v1/marketing/posts/000000000000000000000001/approve', { token: m.token, method: 'POST' })).status, 403, 'approving is its own permission');
  assert.equal((await api('/api/v1/marketing/connections/sandbox/oauth/start', { token: m.token, method: 'POST', body: {} })).status, 403, 'connecting accounts is a settings permission');
  assert.equal((await api('/api/v1/marketing/conversations', { token: o.token })).status, 200);
  const admin = await createMember(o, { accessLevel: 'Admin', permissions: {} });
  assert.equal((await api('/api/v1/marketing/conversations', { token: admin.token })).status, 200, 'an Admin-level member passes every module');
  await TeamMember.updateOne({ _id: m.id }, { $set: { status: 'suspended' } });
  assert.equal((await api('/api/v1/marketing/posts', { token: m.token })).status, 403, 'a suspended member is locked out immediately');
});

it('tenant isolation: workspace B gets 404 for A\'s resources and cannot act on them', async () => {
  const a = await createOwner(); const b = await createOwner();
  const cid = await sandbox(a.token);
  const pid = (await api('/api/v1/marketing/posts', { token: a.token, body: { title: 'A', contentType: 'text', targets: [{ connectionId: cid, caption: 'secret plan' }] } })).json.data.id;
  for (const [m, p, body] of [['GET', `/posts/${pid}`], ['PATCH', `/posts/${pid}`, { title: 'hijack' }], ['DELETE', `/posts/${pid}`], ['POST', `/posts/${pid}/cancel`], ['POST', `/posts/${pid}/validate`], ['DELETE', `/connections/${cid}?confirm=true`]] as any) {
    const r = await api(`/api/v1/marketing${p}`, { token: b.token, method: m, body }); assert.equal(r.status, 404, `${m} ${p}`); assert.equal(r.json.error.code, 'RESOURCE_NOT_FOUND');
  }
  assert.equal((await api('/api/v1/marketing/posts', { token: b.token, body: { title: 'x', contentType: 'text', targets: [{ connectionId: cid, caption: 'use their account' }] } })).status, 404);
  assert.equal((await api('/api/v1/marketing/posts', { token: b.token })).json.data.length, 0);
  assert.equal((await api('/api/v1/marketing/connections', { token: b.token })).json.data.length, 0);
  assert.equal((await api(`/api/v1/marketing/posts/${pid}`, { token: a.token })).status, 200, 'A is unaffected');
  assert.equal((await api(`/api/v1/marketing/connections/${cid}`, { token: a.token, method: 'DELETE' })).json.error.code, 'VALIDATION_ERROR', 'disconnect needs explicit confirmation');
  assert.equal((await api(`/api/v1/marketing/connections/${cid}?confirm=true`, { token: a.token, method: 'DELETE' })).json.data.cancelledPosts, 0);
});

it('webhooks: handshake, signature, alias path, durable storage; OAuth: unavailable providers, single-use state, safe redirects', async () => {
  assert.equal((await api('/api/v1/marketing/webhooks/meta?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=4242')).text, '4242');
  assert.equal((await api('/api/v1/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=4242')).status, 403);
  const body = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'PN_HTTP' }, messages: [{ from: '919000000099', id: `wamid.${Date.now()}`, timestamp: '1700000000', type: 'text', text: { body: 'hi' } }] } }] }] }));
  const sig = 'sha256=' + crypto.createHmac('sha256', 'appsecret').update(body).digest('hex');
  const hdr = (s?: string) => ({ ...(s ? { 'x-hub-signature-256': s } : {}), 'content-type': 'application/json' });
  assert.equal((await api('/api/v1/marketing/webhooks/whatsapp', { raw: body, headers: hdr('sha256=' + '0'.repeat(64)) })).status, 401);
  assert.equal((await api('/api/v1/marketing/webhooks/whatsapp', { raw: body, headers: hdr() })).status, 401);
  const ok1 = await api('/api/v1/webhooks/meta', { raw: body, headers: hdr(sig) });
  assert.equal(ok1.status, 200); assert.equal(ok1.json.received, 1);
  assert.equal((await api('/api/v1/webhooks/meta', { raw: body, headers: hdr(sig) })).json.received, 0, 'a re-delivery is stored once');
  const o = await createOwner(); const tok = o.token;
  assert.equal((await api('/api/v1/marketing/webhook-events/health', { token: tok })).status, 200, 'admin routes are not shadowed by the public :provider handler');

  const li = await api('/api/v1/marketing/connections/linkedin/oauth/start', { token: tok, method: 'POST', body: {} });
  assert.equal(li.status, 409); assert.equal(li.json.error.code, 'PROVIDER_NOT_ENABLED'); assert.ok(li.json.error.details.prerequisites.length);
  assert.equal((await api('/api/v1/marketing/connections/nonsense/oauth/start', { token: tok, method: 'POST', body: {} })).status, 400);
  const start = await api('/api/v1/marketing/connections/meta/oauth/start', { token: tok, method: 'POST', body: {} });
  assert.equal(start.status, 200); const url = new URL(start.json.data.authUrl); const state = url.searchParams.get('state')!;
  assert.equal(url.hostname, 'www.facebook.com'); assert.equal(url.searchParams.get('redirect_uri'), 'https://api.example.com/api/v1/marketing/integrations/meta/callback'); assert.ok(state.length >= 40);
  assert.ok(!(await MarketingOAuthState.findOne({ stateHash: state })), 'only the hash of the state is stored');
  const bad = await api('/api/v1/marketing/integrations/meta/callback?state=forged&code=x'); assert.equal(bad.status, 302); assert.equal(bad.headers.get('location'), 'https://app.example.com/dashboard/marketing/integrations?error=invalid_state');
  assert.equal((await api(`/api/v1/marketing/integrations/meta/callback?state=${state}&error=access_denied`)).headers.get('location'), 'https://app.example.com/dashboard/marketing/integrations?error=access_denied');
  assert.match((await api(`/api/v1/marketing/integrations/meta/callback?state=${state}&code=abc`)).headers.get('location')!, /error=invalid_state/, 'a used state cannot be replayed');
  const wa = await api('/api/v1/marketing/connections/whatsapp/oauth/start', { token: tok, method: 'POST', body: {} }); const wstate = new URL(wa.json.data.authUrl).searchParams.get('state')!;
  assert.match((await api(`/api/v1/marketing/integrations/meta/callback?state=${wstate}&code=abc`)).headers.get('location')!, /error=invalid_state/, 'a state minted for one provider cannot complete another');
  assert.ok(!/evil/.test((await api('/api/v1/marketing/integrations/meta/callback?state=x&redirect=https://evil.example')).headers.get('location')!), 'no open redirect');
});

it('exports are CSV with a BOM, audited and rate limited; limits apply per user with Retry-After', async () => {
  const o = await createOwner(); const tok = o.token;
  const raw: any = await request(app).get('/api/v1/marketing/analytics/export').set('Authorization', `Bearer ${tok}`).buffer(true).parse((res: any, cb: any) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
  const bytes: Buffer = raw.body;
  assert.equal(raw.status, 200); assert.match(String(raw.headers['content-type']), /text\/csv/); assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM so Excel reads ₹ and Devanagari'); assert.match(bytes.subarray(3).toString('utf8'), /^date,provider,account/);
  assert.ok((await api('/api/v1/marketing/audit-events', { token: tok })).json.data.some((x: any) => x.action === 'analytics.exported'));
  let last: any;
  process.env.RATE_LIMITS_OFF = 'false'; // the integration setup switches limits off; this test is about them
  try { for (let i = 0; i < 22; i++) last = await api('/api/v1/marketing/ai/generate', { token: tok, body: { task: 'caption' } }); }
  finally { process.env.RATE_LIMITS_OFF = 'true'; }
  assert.equal(last.status, 429); assert.equal(last.json.code, 'RATE_LIMITED'); assert.ok(last.headers.get('retry-after'));
  const other = await createOwner();
  assert.equal((await api('/api/v1/marketing/overview', { token: other.token })).status, 200, 'another user is unaffected');
});

it('Swagger: every route is documented and the spec builds', () => {
  const paths = Object.keys((swaggerSpec as any).paths).filter((p) => p.startsWith('/api/v1/marketing'));
  assert.ok(paths.length >= 90, `documented marketing paths: ${paths.length}`);
  for (const p of ['/api/v1/marketing/overview', '/api/v1/marketing/posts/{id}/schedule', '/api/v1/marketing/webhooks/{provider}', '/api/v1/marketing/integrations/{provider}/callback']) assert.ok(paths.includes(p), p);
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../src/routes/marketing.ts'), 'utf8');
  const routes = (src.match(/^router\.(get|post|patch|delete)\(/gm) || []).length; const docs = (src.match(/^ \*   (get|post|patch|delete):$/gm) || []).length;
  assert.equal(routes, docs, 'one Swagger entry per route');
});

it('a browser on another origin can call Marketing: the preflight allows the headers the screens send, and the request id is readable', async () => {
  // Backend and frontend run on different ports in development, so every If-Match / Idempotency-Key request is preceded by this check.
  const pre = await request(app).options('/api/v1/marketing/settings').set('Origin', 'http://localhost:5173')
    .set('Access-Control-Request-Method', 'PATCH').set('Access-Control-Request-Headers', 'authorization,content-type,if-match,idempotency-key');
  assert.equal(pre.status, 204);
  const allowed = String(pre.headers['access-control-allow-headers']).toLowerCase();
  for (const h of ['if-match', 'idempotency-key', 'authorization', 'content-type']) assert.ok(allowed.includes(h), `${h} must be allowed, got: ${allowed}`);
  const owner = await createOwner();
  const res = await request(app).get('/api/v1/marketing/capabilities').set('Origin', 'http://localhost:5173').set('Authorization', `Bearer ${owner.token}`);
  assert.equal(res.status, 200);
  assert.ok(String(res.headers['access-control-expose-headers']).toLowerCase().includes('x-request-id'), 'the frontend reads x-request-id to show a reference');
});

it('the request id a person is shown is the one in the response header (so it can be matched to the error log)', async () => {
  const owner = await createOwner();
  const ok = await request(app).get('/api/v1/marketing/capabilities').set('Authorization', `Bearer ${owner.token}`);
  assert.equal(ok.headers['x-request-id'], ok.body.meta.requestId);
  const bad = await request(app).get('/api/v1/marketing/posts/not-an-id').set('Authorization', `Bearer ${owner.token}`);
  assert.equal(bad.status, 404);
  assert.equal(bad.headers['x-request-id'], bad.body.error.requestId);
  const sent = await request(app).get('/api/v1/marketing/capabilities').set('Authorization', `Bearer ${owner.token}`).set('X-Request-Id', 'support-trace-12345');
  assert.equal(sent.body.meta.requestId, 'support-trace-12345', 'an id supplied by the caller is kept');
});
