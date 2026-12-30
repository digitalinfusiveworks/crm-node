/**
 * Tenant-isolation and secret-leak sweeps (backlog 128, 129). Driven by the route table itself, so a new route cannot be added
 * without being attacked here: an unknown :param fails the guard test until the sweep learns it.
 *   1) Every route that takes a resource id is called by ANOTHER workspace with workspace A's real ids: it must be refused
 *      (never 2xx, never 5xx) and A's data must be byte-for-byte unchanged afterwards.
 *   2) Every list/read route called by workspace B must not contain any of A's ids.
 *   3) Every read route (and failing requests) called by A must never contain a credential, a cipher or a server secret.
 */
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import app from '../../src/app';
import MarketingAutomation from '../../src/models/MarketingAutomation';
import MarketingCampaign from '../../src/models/MarketingCampaign';
import MarketingComment from '../../src/models/MarketingComment';
import MarketingConnection from '../../src/models/MarketingConnection';
import MarketingContact from '../../src/models/MarketingContact';
import MarketingConversation from '../../src/models/MarketingConversation';
import MarketingImport from '../../src/models/MarketingImport';
import MarketingMedia from '../../src/models/MarketingMedia';
import MarketingMessage from '../../src/models/MarketingMessage';
import MarketingPost from '../../src/models/MarketingPost';
import MarketingPublishingJob from '../../src/models/MarketingPublishingJob';
import MarketingSegment from '../../src/models/MarketingSegment';
import MarketingSettings from '../../src/models/MarketingSettings';
import MarketingWebhookEvent from '../../src/models/MarketingWebhookEvent';
import MarketingWhatsAppCampaign from '../../src/models/MarketingWhatsAppCampaign';
import MarketingWhatsAppTemplate from '../../src/models/MarketingWhatsAppTemplate';
import { importContacts, saveSegment, upsertContact } from '../../src/services/marketing/audienceService';
import { saveAutomation } from '../../src/services/marketing/automationService';
import { saveCampaign } from '../../src/services/marketing/campaignService';
import { upsertDiscovered } from '../../src/services/marketing/connectionService';
import { ingestComment, ingestMessage } from '../../src/services/marketing/inboxService';
import { createPost, schedulePost } from '../../src/services/marketing/publishingService';
import { createCampaign } from '../../src/services/marketing/whatsappService';
import { getSettings } from '../../src/services/marketing/settingsService';
import { createOwner } from '../helpers/factories';

const SECRET_ACCESS = 'SECRET_ACCESS_TOKEN_ABC123'; const SECRET_REFRESH = 'SECRET_REFRESH_XYZ789';
Object.assign(process.env, { TOKEN_ENCRYPTION_KEY: 't'.repeat(40), META_APP_ID: 'APP', META_APP_SECRET: 'appsecret-must-never-leak', META_WEBHOOK_VERIFY_TOKEN: 'verify-token-must-never-leak', ANTHROPIC_API_KEY: 'sk-ant-must-never-leak' });
const BASE = '/api/v1/marketing';

// ── the route table, read from source ───────────────────────────────────────
type Route = { method: 'get' | 'post' | 'patch' | 'delete'; path: string };
const routes: Route[] = [...fs.readFileSync(path.join(__dirname, '../../src/routes/marketing.ts'), 'utf8').matchAll(/^router\.(get|post|patch|delete)\('([^']+)'/gm)].map((m) => ({ method: m[1] as Route['method'], path: m[2] }));

async function seed() {
  const a = await createOwner(); const ws = a.id; const ctx = { workspaceId: ws, actor: { id: ws, model: 'User' as const, isOwner: true }, requestId: 'req_iso' };
  await getSettings(ws); await MarketingSettings.updateOne({ workspaceId: ws }, { $set: { 'approval.requireForAll': false } });
  const [sb] = await upsertDiscovered(ctx, 'sandbox', [{ provider: 'sandbox', providerAccountId: `sbx_${ws}`, displayName: 'Sbx', accountType: 'channel', accessToken: 'sbx-token', scopes: [], metadata: {} }] as any, null, [true]);
  const [fb] = await upsertDiscovered(ctx, 'meta', [{ provider: 'facebook', providerAccountId: 'PAGE_A', displayName: 'Page A', accountType: 'page', accessToken: SECRET_ACCESS, refreshToken: SECRET_REFRESH, tokenExpiresAt: new Date(Date.now() + 40 * 86_400_000), scopes: ['pages_show_list', 'pages_manage_posts'], metadata: {} }] as any, null, [true]);
  const { contact } = await upsertContact(ctx, { name: 'Ananya', email: 'ananya@example.com', phone: '+919800000001' });
  const staticSeg = await saveSegment(ctx, null, { name: 'Chosen', type: 'static', contactIds: [String(contact._id)] });
  const tpl = await MarketingWhatsAppTemplate.create({ workspaceId: ws, connectionId: sb._id, providerTemplateId: 'tpl1', name: 'promo', language: 'en', category: 'MARKETING', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hello' }] } as any);
  const wa = await createCampaign(ctx, { name: 'WA', connectionId: String(sb._id), templateId: String(tpl._id), segmentId: String(staticSeg._id), variableMap: [] });
  const post = await createPost(ctx, { title: 'Draft', contentType: 'text', targets: [{ connectionId: String(sb._id), caption: 'a draft post body' }] });
  const live = await createPost(ctx, { title: 'Queued', contentType: 'text', targets: [{ connectionId: String(sb._id), caption: 'a queued post body' }] });
  await schedulePost(ctx, String(live._id), { scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
  const job = (await MarketingPublishingJob.findOne({ workspaceId: ws }))!;
  const m = (await ingestMessage(sb, { providerUserId: 'U1', providerMessageId: 'm1', text: 'hello', at: new Date(), name: 'Customer' }))!;
  const message = (await MarketingMessage.findOne({ conversationId: m.conversation._id }))!;
  const comment = (await ingestComment(sb, { providerCommentId: 'c1', providerPostId: 'p1', authorId: 'U9', authorName: 'Ravi', text: 'nice', at: new Date() }))!;
  const campaign = await saveCampaign(ctx, null, { name: 'Camp' });
  const automation = await saveAutomation(ctx, null, { name: 'Auto', graph: { trigger: { type: 'comment_contains_keyword', connectionId: String(sb._id), config: { keywords: ['x'] } }, conditions: [], actions: [{ type: 'notify_team', config: { message: 'hi' } }] } });
  const media = await MarketingMedia.create({ workspaceId: ws, storageKey: `k/${ws}`, bucket: 'b', filename: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 10, kind: 'image', status: 'ready' });
  await importContacts(ctx, { rows: [{ n: 'Imp', e: 'imp@example.com' }], mapping: { name: 'n', email: 'e' } } as any);
  const imp = (await MarketingImport.findOne({ workspaceId: ws }))!;
  const event = await MarketingWebhookEvent.create({ provider: 'facebook', eventKey: `ev_${ws}`, objectType: 'page', status: 'dead', normalized: [{ kind: 'message_in', providerAccountId: 'PAGE_A' }] });
  const ids = {
    post: String(post._id), target: String(post.targets[0]._id), job: String(job._id), conn: String(fb._id), media: String(media._id), convo: String(m.conversation._id), message: String(message._id),
    comment: String(comment._id), wa: String(wa._id), imp: String(imp._id), seg: String(staticSeg._id), contact: String(contact._id), camp: String(campaign._id), auto: String(automation._id), event: String(event._id),
  };
  return { a, ws, ids, all: [...Object.values(ids), ws, String(sb._id), String(live._id), String(tpl._id)] };
}

/** Which real id fills each :param of each route. An unknown route shape fails loudly so the sweep cannot go stale. */
function fill(p: string, ids: Record<string, string>): { url: string } | 'skip' {
  const map: Array<[RegExp, Record<string, string>]> = [
    [/^\/posts\/:id\/targets\/:targetId\//, { id: ids.post, targetId: ids.target }], [/^\/(analytics\/)?posts\/:id/, { id: ids.post }],
    [/^\/publishing-jobs\/:id/, { id: ids.job }], [/^\/connections\/:id/, { id: ids.conn }], [/^\/media\/:id/, { id: ids.media }],
    [/^\/conversations\/:id\/messages\/:messageId\//, { id: ids.convo, messageId: ids.message }], [/^\/conversations\/:id/, { id: ids.convo }], [/^\/comments\/:id/, { id: ids.comment }],
    [/^\/whatsapp\/campaigns\/:id/, { id: ids.wa }], [/^\/audiences\/imports\/:id/, { id: ids.imp }], [/^\/audiences\/:id/, { id: ids.seg }], [/^\/contacts\/:id/, { id: ids.contact }],
    [/^\/(analytics\/)?campaigns\/:id/, { id: ids.camp }], [/^\/automations\/:id/, { id: ids.auto }], [/^\/webhook-events\/:id/, { id: ids.event }],
  ];
  if (/^\/connections\/:provider\//.test(p)) return 'skip'; // :provider is a platform name, not a resource
  const hit = map.find(([re]) => re.test(p));
  if (!hit) throw new Error(`The isolation sweep does not know how to fill the parameters of ${p}. Teach it in fill() so the new route is attacked.`);
  return { url: p.replace(/:(\w+)/g, (_m, k) => hit[1][k] ?? (() => { throw new Error(`no value for :${k} in ${p}`); })()) };
}
const call = (method: string, url: string, token: string, body?: any, headers: Record<string, string> = {}) => {
  let r: any = (request(app) as any)[method](url).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', `sweep-key-${Math.random().toString(36).slice(2, 12)}`);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return body !== undefined ? r.send(body) : r;
};
const snapshot = async (ws: string) => JSON.stringify(await Promise.all([MarketingPost, MarketingConnection, MarketingConversation, MarketingMessage, MarketingComment, MarketingSegment, MarketingContact, MarketingCampaign, MarketingAutomation, MarketingWhatsAppCampaign, MarketingMedia, MarketingPublishingJob].map((M: any) => M.find({ workspaceId: ws }).sort({ _id: 1 }).lean())).then((x) => x.concat([] as any)).then(async (x) => [...x, await MarketingWebhookEvent.find({}).sort({ _id: 1 }).lean()]));

it('guard: the sweep sees the whole route table and understands every parameter', async () => {
  assert.ok(routes.length >= 110, `read ${routes.length} routes`);
  const swagger = (fs.readFileSync(path.join(__dirname, '../../src/routes/marketing.ts'), 'utf8').match(/^ \*   (get|post|patch|delete):$/gm) || []).length;
  assert.equal(routes.length, swagger, 'every route read here has its Swagger entry (and vice versa)');
  const { ids } = await seed();
  for (const r of routes.filter((x) => x.path.includes(':'))) assert.doesNotThrow(() => fill(r.path, ids), r.path);
});

it('ISOLATION: every route that takes a resource id refuses another workspace, and changes nothing', async () => {
  const A = await seed(); const B = await createOwner();
  const before = await snapshot(A.ws);
  const failures: string[] = []; let attacked = 0;
  for (const r of routes.filter((x) => x.path.includes(':'))) {
    const f = fill(r.path, A.ids); if (f === 'skip') continue;
    const extra = r.method === 'delete' && /^\/connections\/:id$/.test(r.path) ? '?confirm=true' : '';
    const body = r.method === 'get' || r.method === 'delete' ? undefined : /\/erase$/.test(r.path) ? { confirm: true } : {};
    const res = await call(r.method, `${BASE}${f.url}${extra}`, B.token, body); attacked++;
    if (res.status >= 500 || (res.status >= 200 && res.status < 300) || res.status === 302) failures.push(`${r.method.toUpperCase()} ${r.path} -> ${res.status} ${String(res.text).slice(0, 120)}`);
    const text = JSON.stringify(res.body ?? '') + String(res.text ?? '');
    for (const id of A.all) if (text.includes(id) && !/^\/(posts|conversations|comments|audiences|contacts|campaigns|automations|media|connections|whatsapp\/campaigns|publishing-jobs|webhook-events|analytics)\//.test(r.path)) failures.push(`${r.method.toUpperCase()} ${r.path} echoed one of A's ids`);
  }
  assert.ok(attacked >= 55, `attacked ${attacked} routes`);
  assert.deepEqual(failures, [], failures.join('\n'));
  assert.equal(await snapshot(A.ws), before, "workspace A's data changed during the attack");
  assert.equal((await call('get', `${BASE}/posts/${A.ids.post}`, A.a.token)).status, 200, 'A is unaffected');
});

it('ISOLATION: no list or read route shows workspace A\'s data to workspace B', async () => {
  const A = await seed(); const B = await createOwner();
  const reads = routes.filter((r) => r.method === 'get' && !r.path.includes(':') && !/\/(export|callback)$/.test(r.path));
  const leaks: string[] = []; let n = 0;
  for (const r of reads) {
    const res = await call('get', `${BASE}${r.path}`, B.token); n++;
    assert.ok(res.status < 500, `${r.path} -> ${res.status}`);
    const text = JSON.stringify(res.body ?? '') + String(res.text ?? '');
    for (const id of A.all) if (text.includes(id)) leaks.push(`${r.path} contains ${id}`);
    for (const word of ['ananya', 'Page A', 'PAGE_A', 'Chosen']) if (text.includes(word)) leaks.push(`${r.path} contains "${word}"`);
  }
  for (const p of ['/contacts/export', '/analytics/export']) { const res = await call('get', `${BASE}${p}`, B.token); const t = String(res.text); if (/ananya|example\.com/i.test(t)) leaks.push(`${p} contains A's contacts`); }
  assert.ok(n >= 25, `read ${n} list routes`);
  assert.deepEqual(leaks, []);
});

it('WEBHOOKS: health and replay see only the caller\'s own accounts', async () => {
  const A = await seed(); const B = await createOwner();
  const ctxB = { workspaceId: B.id, actor: { id: B.id, model: 'User' as const, isOwner: true }, requestId: 'r' };
  await upsertDiscovered(ctxB, 'meta', [{ provider: 'facebook', providerAccountId: 'PAGE_B', displayName: 'Page B', accountType: 'page', accessToken: 'b-token', scopes: ['pages_show_list'], metadata: {} }] as any, null, [true]);
  const own = await MarketingWebhookEvent.create({ provider: 'facebook', eventKey: `evB_${B.id}`, objectType: 'page', status: 'dead', normalized: [{ kind: 'message_in', providerAccountId: 'PAGE_B' }] });
  await MarketingWebhookEvent.create({ provider: 'facebook', eventKey: 'orphan', objectType: 'page', status: 'dead', normalized: [{ kind: 'message_in', providerAccountId: 'NOBODY' }] });
  const healthA = (await call('get', `${BASE}/webhook-events/health`, A.a.token)).body.data; const healthB = (await call('get', `${BASE}/webhook-events/health`, B.token)).body.data;
  assert.equal(healthA.dead, 1, "A sees only A's dead event, not B's or the unmatched one"); assert.equal(healthB.dead, 1);
  assert.equal((await call('get', `${BASE}/integrations/health`, B.token)).body.data.webhooks.dead, 1);
  assert.equal((await call('post', `${BASE}/webhook-events/${A.ids.event}/replay`, B.token, {})).status, 404, "B cannot re-queue A's event");
  assert.equal((await MarketingWebhookEvent.findById(A.ids.event))!.status, 'dead');
  assert.equal((await call('post', `${BASE}/webhook-events/${own._id}/replay`, B.token, {})).status, 200); assert.equal((await MarketingWebhookEvent.findById(own._id))!.status, 'received');
  const audit = (await call('get', `${BASE}/audit-events`, B.token)).body.data; assert.ok(audit.some((e: any) => e.action === 'webhook.replayed'), 'a replay is recorded in the audit trail (and so is attributable)');
  assert.equal((await call('post', `${BASE}/webhook-events/not-an-id/replay`, B.token, {})).status, 404);
});

it('SECRETS: no read route, error response or audit event ever contains a credential, a cipher or a server secret', async () => {
  const A = await seed();
  const forbidden = [SECRET_ACCESS, SECRET_REFRESH, 'appsecret-must-never-leak', 'verify-token-must-never-leak', 'sk-ant-must-never-leak', 't'.repeat(40)];
  const bannedKeys = /accessTokenCipher|refreshTokenCipher|codeVerifierCipher|stateHash|"password"|clientSecret/i;
  const hits: string[] = []; let n = 0;
  const scan = (label: string, res: any) => { n++; const t = JSON.stringify(res.body ?? '') + String(res.text ?? ''); for (const f of forbidden) if (t.includes(f)) hits.push(`${label} leaked a secret value`); if (bannedKeys.test(t)) hits.push(`${label} exposes a credential field`); };
  for (const r of routes.filter((x) => x.method === 'get' && !/\/(callback)$/.test(x.path))) {
    const f = r.path.includes(':') ? fill(r.path, A.ids) : { url: r.path }; if (f === 'skip') continue;
    scan(`GET ${r.path}`, await call('get', `${BASE}${f.url}`, A.a.token));
  }
  // failing requests must not echo secrets either
  scan('bad id', await call('get', `${BASE}/connections/not-an-id`, A.a.token));
  scan('bad body', await call('post', `${BASE}/posts`, A.a.token, { title: SECRET_ACCESS, targets: 'x' }));
  scan('oauth forged callback', await request(app).get(`${BASE}/integrations/meta/callback?state=${SECRET_REFRESH}&code=${SECRET_ACCESS}`));
  scan('webhook bad signature', await request(app).post('/api/v1/webhooks/meta').set('Content-Type', 'application/json').set('x-hub-signature-256', 'sha256=bad').send(`{"token":"${SECRET_ACCESS}"}`));
  scan('connections list', await call('get', `${BASE}/connections`, A.a.token)); scan('audit', await call('get', `${BASE}/audit-events?limit=200`, A.a.token));
  assert.ok(n >= 50, `scanned ${n} responses`);
  assert.deepEqual(hits, []);
  // and at rest the tokens really are encrypted
  const stored: any = await MarketingConnection.findOne({ workspaceId: A.ws, provider: 'facebook' }).select('+accessTokenCipher +refreshTokenCipher').lean();
  assert.ok(stored.accessTokenCipher && !stored.accessTokenCipher.includes(SECRET_ACCESS) && !stored.refreshTokenCipher.includes(SECRET_REFRESH));
});
