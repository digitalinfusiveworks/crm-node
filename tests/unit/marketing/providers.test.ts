import assert from 'node:assert/strict';
import { setProviderFetch, providerCall } from '../../../src/services/marketing/providers/http';
import { facebookAdapter, instagramAdapter, metaOAuth, igPoll } from '../../../src/services/marketing/providers/meta';
import { whatsappMessaging, whatsappOAuth } from '../../../src/services/marketing/providers/whatsapp';
import { sandboxAdapter, resetSandbox, sandboxWhatsApp } from '../../../src/services/marketing/providers/sandbox';
import { effectiveCapabilities, directory, getAdapter } from '../../../src/services/marketing/providers/registry';
import { ProviderHttpError, ProviderPendingError } from '../../../src/services/marketing/providers/types';
import { classifyProviderFailure } from '../../../src/services/marketing/retryRules';

process.env.META_APP_ID = 'APP'; process.env.META_APP_SECRET = 'SECRET'; process.env.META_GRAPH_API_VERSION = 'v21.0';
igPoll.ms = 1; igPoll.attempts = 2;

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
let calls: Call[] = [];
/** Script responses by URL substring, first match wins; each entry may be consumed once or reused. */
function script(routes: Array<{ match: string | RegExp; method?: string; status?: number; json?: any; headers?: Record<string, string>; throws?: any; once?: boolean }>) {
  calls = [];
  const left = routes.map((r) => ({ ...r }));
  setProviderFetch(async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const i = left.findIndex((r) => (typeof r.match === 'string' ? url.includes(r.match) : r.match.test(url)) && (!r.method || r.method === init.method));
    if (i < 0) throw new Error(`unscripted call ${init.method} ${url}`);
    const r = left[i];
    if (r.once) left.splice(i, 1);
    if (r.throws) throw r.throws;
    const status = r.status ?? 200;
    const text = JSON.stringify(r.json ?? {});
    return { status, ok: status < 400, headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null }, text: async () => text };
  });
}
afterEach(() => { setProviderFetch(null); resetSandbox(); });

const ctx = (provider: any, metadata: any = {}, extra: any = {}) => ({ accessToken: 'TOK123', connection: { id: 'c1', workspaceId: 'w1', provider, providerAccountId: metadata.pageId ?? metadata.igUserId ?? metadata.phoneNumberId ?? 'ACC', displayName: 'x', scopes: [], metadata, ...extra } });
const pub = (over: any = {}) => ({ contentType: 'image' as const, caption: 'Hello', media: [{ url: 'https://s3/x.jpg', kind: 'image' as const, mimeType: 'image/jpeg' }], options: {}, idempotencyKey: 'k1', ...over });

// ── transport ───────────────────────────────────────────────────────────────
test('transport: token goes in the Authorization header, never the URL; form bodies are encoded', async () => {
  script([{ match: '/me', json: { ok: 1 } }]);
  await providerCall('https://graph.facebook.com/v21.0/me', { token: 'SECRETTOK', query: { fields: 'id' } });
  assert.equal(calls[0].headers.Authorization, 'Bearer SECRETTOK');
  assert.ok(!calls[0].url.includes('SECRETTOK'));
  script([{ match: '/x', json: {} }]);
  await providerCall('https://graph.facebook.com/x', { form: { a: '1', b: undefined, c: 'two words' } });
  assert.equal(calls[0].body, 'a=1&c=two+words');
  assert.equal(calls[0].method, 'POST');
});
test('transport: HTTP errors carry code, status and Retry-After; messages are redacted', async () => {
  script([{ match: '/me', status: 429, headers: { 'retry-after': '7' }, json: { error: { code: 4, message: 'Too many calls for access_token=EAAB123456789012345678901234' } } }]);
  await assert.rejects(providerCall('https://graph.facebook.com/me'), (e: any) => {
    assert.ok(e instanceof ProviderHttpError);
    assert.equal(e.failure.status, 429); assert.equal(e.failure.code, 4); assert.equal(e.failure.retryAfterHeader, '7');
    assert.ok(!/EAAB1234/.test(e.failure.message ?? '') && !/EAAB1234/.test(e.message));
    assert.equal(classifyProviderFailure(e.failure).failureClass, 'rate_limit');
    return true;
  });
});
test('transport: network failures are classified by whether the request could have been processed', async () => {
  script([{ match: '/p', throws: Object.assign(new Error('x'), { name: 'TimeoutError' }) }]);
  await assert.rejects(providerCall('https://g/p', { method: 'POST', json: {}, idempotent: false }), (e: any) => {
    assert.equal(classifyProviderFailure(e.failure).failureClass, 'uncertain'); return true;
  });
  script([{ match: '/p', throws: Object.assign(new Error('x'), { cause: { code: 'ENOTFOUND' } }) }]);
  await assert.rejects(providerCall('https://g/p', { method: 'POST', json: {}, idempotent: false }), (e: any) => {
    assert.equal(classifyProviderFailure(e.failure).retryable, true); return true;
  });
});

// ── Meta OAuth ──────────────────────────────────────────────────────────────
test('meta OAuth: auth URL carries state, redirect and the minimal scope list', () => {
  const u = new URL(metaOAuth.buildAuthUrl({ state: 'S', redirectUri: 'https://api.example.com/cb' }));
  assert.equal(u.searchParams.get('state'), 'S');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://api.example.com/cb');
  assert.equal(u.searchParams.get('client_id'), 'APP');
  assert.match(u.searchParams.get('scope')!, /pages_manage_posts/);
  assert.ok(!u.toString().includes('SECRET'));
});
test('meta OAuth: code exchange is server-side POST (secret never in a URL), upgrades to long-lived, reads granted scopes', async () => {
  script([
    { match: '/oauth/access_token', json: { access_token: 'SHORT' }, once: true },
    { match: '/oauth/access_token', json: { access_token: 'LONG', expires_in: 5184000 } },
    { match: '/me/permissions', json: { data: [{ permission: 'pages_manage_posts', status: 'granted' }, { permission: 'pages_messaging', status: 'declined' }] } },
  ]);
  const t = await metaOAuth.exchangeCode({ code: 'CODE', redirectUri: 'https://api.example.com/cb' });
  assert.equal(t.accessToken, 'LONG');
  assert.deepEqual(t.scopes, ['pages_manage_posts']);
  assert.ok(t.expiresAt && t.expiresAt.getTime() > Date.now());
  assert.equal(calls[0].method, 'POST');
  assert.ok(calls.every((c) => !c.url.includes('SECRET') && !c.url.includes('CODE')));
  assert.match(calls[0].body!, /client_secret=SECRET/);
});
test('meta OAuth: discovery yields Pages and the Instagram accounts linked to them; skips Pages we cannot manage', async () => {
  script([{ match: '/me/accounts', json: { data: [
    { id: 'P1', name: 'Page One', access_token: 'PT1', picture: { data: { url: 'u' } }, instagram_business_account: { id: 'IG1', username: 'pageone' } },
    { id: 'P2', name: 'No rights' },
    { id: 'P3', name: 'Page Three', access_token: 'PT3' },
  ] } }]);
  const a = await metaOAuth.discoverAccounts({ accessToken: 'U', scopes: ['pages_manage_posts'] });
  assert.deepEqual(a.map((x) => [x.provider, x.providerAccountId]), [['facebook', 'P1'], ['instagram', 'IG1'], ['facebook', 'P3']]);
  assert.equal(a[1].parentIndex, 0);
  assert.equal(a[1].metadata.pageId, 'P1');
  assert.equal(a[0].accessToken, 'PT1'); // the Page token, not the user token
});

// ── Facebook publishing ─────────────────────────────────────────────────────
test('facebook: text → /feed, single image → /photos, several images → unpublished uploads then one /feed', async () => {
  script([{ match: '/P1/feed', json: { id: 'P1_100' } }]);
  const r = await facebookAdapter.publish!(ctx('facebook', { pageId: 'P1' }), pub({ contentType: 'text', media: [] }));
  assert.equal(r.providerPostId, 'P1_100');
  assert.equal(r.providerPostUrl, 'https://www.facebook.com/P1_100');
  assert.match(calls[0].body!, /message=Hello/);

  script([{ match: '/P1/photos', json: { id: 'ph1', post_id: 'P1_101' } }]);
  assert.equal((await facebookAdapter.publish!(ctx('facebook', { pageId: 'P1' }), pub())).providerPostId, 'P1_101');

  script([{ match: '/P1/photos', json: { id: 'phX' } }, { match: '/P1/feed', json: { id: 'P1_102' } }]);
  const m = await facebookAdapter.publish!(ctx('facebook', { pageId: 'P1' }), pub({ media: [{ url: 'a', kind: 'image', mimeType: 'image/jpeg' }, { url: 'b', kind: 'image', mimeType: 'image/jpeg' }] }));
  assert.equal(m.providerPostId, 'P1_102');
  assert.equal(calls.filter((c) => c.url.includes('/photos')).length, 2);
  assert.ok(calls.filter((c) => c.url.includes('/photos')).every((c) => /published=false/.test(c.body!)));
  assert.match(decodeURIComponent(calls[2].body!), /attached_media\[1\]/);
});
test('facebook: an expired token surfaces as an auth failure the worker can act on', async () => {
  script([{ match: '/feed', status: 400, json: { error: { code: 190, message: 'expired' } } }]);
  await assert.rejects(facebookAdapter.publish!(ctx('facebook', { pageId: 'P1' }), pub({ contentType: 'text', media: [] })), (e: any) => {
    assert.equal(classifyProviderFailure(e.failure).errorCode, 'CONNECTION_REAUTH_REQUIRED'); return true;
  });
});

// ── Instagram publishing ────────────────────────────────────────────────────
test('instagram: image → container, wait for FINISHED, then publish; the container id is persisted BEFORE publishing', async () => {
  script([
    { match: '/IG1/media_publish', json: { id: 'M1' } },
    { match: '/IG1/media', json: { id: 'CONT1' } },
    { match: '/CONT1', json: { status_code: 'FINISHED' } },
    { match: '/M1', json: { permalink: 'https://instagram.com/p/abc' } },
  ]);
  const order: string[] = [];
  const r = await instagramAdapter.publish!(ctx('instagram', { igUserId: 'IG1', pageId: 'P1' }), pub({ onRequestRef: async (ref: string) => { order.push(`ref:${ref}@${calls.length}`); } }));
  assert.equal(r.providerPostId, 'M1'); assert.equal(r.providerPostUrl, 'https://instagram.com/p/abc');
  assert.deepEqual(order, ['ref:CONT1@1']); // saved after 1 call (container) and before media_publish
  assert.ok(calls.findIndex((c) => c.url.includes('media_publish')) > 1);
});
test('instagram: resuming with a saved container never creates a second one', async () => {
  script([{ match: '/CONT1', json: { status_code: 'FINISHED' } }, { match: '/IG1/media_publish', json: { id: 'M2' } }, { match: '/M2', json: {} }]);
  const r = await instagramAdapter.publish!(ctx('instagram', { igUserId: 'IG1' }), pub({ resumeRef: 'CONT1' }));
  assert.equal(r.providerPostId, 'M2');
  assert.ok(!calls.some((c) => /\/IG1\/media$/.test(c.url.split('?')[0])));
});
test('instagram: a container already PUBLISHED is not published twice', async () => {
  script([{ match: '/CONT1', json: { status_code: 'PUBLISHED' } }]);
  const r = await instagramAdapter.publish!(ctx('instagram', { igUserId: 'IG1' }), pub({ resumeRef: 'CONT1' }));
  assert.equal(r.providerPostId, 'CONT1');
  assert.ok(!calls.some((c) => c.url.includes('media_publish')));
});
test('instagram: a video still processing is "pending", not a failure, and keeps its reference', async () => {
  script([{ match: '/IG1/media', json: { id: 'CONT9' } }, { match: '/CONT9', json: { status_code: 'IN_PROGRESS' } }]);
  await assert.rejects(instagramAdapter.publish!(ctx('instagram', { igUserId: 'IG1' }), pub({ contentType: 'reel', media: [{ url: 'v', kind: 'video', mimeType: 'video/mp4' }] })), (e: any) => {
    assert.ok(e instanceof ProviderPendingError); assert.equal(e.requestRef, 'CONT9'); return true;
  });
  assert.match(calls[0].body!, /media_type=REELS/);
});
test('instagram: carousel builds item containers then a parent', async () => {
  script([{ match: '/IG1/media', json: { id: 'CH' }, once: true }, { match: '/IG1/media', json: { id: 'CH2' }, once: true }, { match: '/IG1/media', json: { id: 'PARENT' }, once: true }, { match: '/PARENT', json: { status_code: 'FINISHED' } }, { match: 'media_publish', json: { id: 'M3' } }, { match: '/M3', json: {} }]);
  await instagramAdapter.publish!(ctx('instagram', { igUserId: 'IG1' }), pub({ contentType: 'carousel', media: [{ url: 'a', kind: 'image', mimeType: 'image/jpeg' }, { url: 'b', kind: 'image', mimeType: 'image/jpeg' }] }));
  const create = calls.filter((c) => /\/IG1\/media$/.test(c.url));
  assert.equal(create.length, 3);
  assert.match(create[0].body!, /is_carousel_item=true/);
  assert.match(decodeURIComponent(create[2].body!), /media_type=CAROUSEL&children=CH,CH2/);
});
test('instagram: a container that errored is a validation failure, not an endless retry', async () => {
  script([{ match: '/IG1/media', json: { id: 'C' } }, { match: '/C', json: { status_code: 'ERROR' } }]);
  await assert.rejects(instagramAdapter.publish!(ctx('instagram', { igUserId: 'IG1' }), pub()), (e: any) => classifyProviderFailure(e.failure).failureClass === 'validation');
});
test('instagram: reconciliation reads the container status', async () => {
  const c = ctx('instagram', { igUserId: 'IG1' });
  script([{ match: '/C1', json: { status_code: 'PUBLISHED' } }]);
  assert.deepEqual(await instagramAdapter.checkPublishStatus!(c, 'C1'), { state: 'published', providerPostId: 'C1' });
  script([{ match: '/C1', json: { status_code: 'FINISHED' } }]);
  assert.deepEqual(await instagramAdapter.checkPublishStatus!(c, 'C1'), { state: 'not_published' });
  assert.deepEqual(await instagramAdapter.checkPublishStatus!(c, null), { state: 'unknown' });
});

// ── Comments, messages, insights ────────────────────────────────────────────
test('replying to comments and sending DMs use the right endpoints per platform', async () => {
  script([{ match: '/c1/comments', json: { id: 'r1' } }]);
  assert.equal((await facebookAdapter.replyToComment!(ctx('facebook', { pageId: 'P1' }), { commentId: 'c1', text: 'hi' })).providerReplyId, 'r1');
  script([{ match: '/c2/replies', json: { id: 'r2' } }]);
  assert.equal((await instagramAdapter.replyToComment!(ctx('instagram', { igUserId: 'IG1', pageId: 'P1' }), { commentId: 'c2', text: 'hi' })).providerReplyId, 'r2');
  script([{ match: '/P1/messages', json: { message_id: 'mid1' } }]);
  await instagramAdapter.sendMessage!(ctx('instagram', { igUserId: 'IG1', pageId: 'P1' }), { recipientId: 'U1', text: 'hello' });
  const body = JSON.parse(calls[0].body!);
  assert.equal(body.messaging_type, 'RESPONSE'); assert.equal(body.recipient.id, 'U1');
});
test('insights: one rejected metric is reported as unavailable and does not lose the others', async () => {
  script([
    { match: 'metric=reach', json: { data: [{ name: 'reach', values: [{ value: 12, end_time: '2026-11-02T08:00:00+0000' }] }] } },
    { match: 'metric=follower_count', status: 400, json: { error: { code: 100, message: 'metric not supported' } } },
  ]);
  const r = await instagramAdapter.syncInsights!(ctx('instagram', { igUserId: 'IG1' }), { from: new Date('2026-11-01'), to: new Date('2026-11-05') });
  assert.deepEqual(r.rows, [{ field: 'reach', value: 12, date: '2026-11-02' }]);
  assert.deepEqual(r.unavailable, ['follower_count']);
  assert.equal(r.apiVersion, 'v21.0');
});

// ── WhatsApp ────────────────────────────────────────────────────────────────
test('whatsapp: discovery finds WABAs from granular scopes, then their phone numbers', async () => {
  script([
    { match: '/debug_token', json: { data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['W1'] }, { scope: 'business_management', target_ids: ['B1'] }] } } },
    { match: '/W1/phone_numbers', json: { data: [{ id: 'PN1', display_phone_number: '+91 98765 43210', verified_name: 'Acme', quality_rating: 'GREEN' }] } },
    { match: '/W1', json: { id: 'W1', name: 'Acme WABA' } },
  ]);
  const a = await whatsappOAuth.discoverAccounts({ accessToken: 'U', scopes: ['whatsapp_business_management'] });
  assert.equal(a.length, 1);
  assert.equal(a[0].providerAccountId, 'PN1'); assert.equal(a[0].metadata.wabaId, 'W1'); assert.equal(a[0].metadata.phoneNumberId, 'PN1');
  assert.equal(calls[0].headers.Authorization, 'Bearer APP|SECRET'); // app token in a header, not the URL
});
test('whatsapp: templates are paged and statuses upper-cased', async () => {
  script([
    { match: '/W1/message_templates', once: true, json: { data: [{ id: '1', name: 'promo', language: 'en', category: 'MARKETING', status: 'approved', components: [{ type: 'BODY', text: 'Hi {{1}}' }] }], paging: { next: 'https://graph.facebook.com/v21.0/W1/message_templates?after=X' } } },
    { match: 'after=X', json: { data: [{ id: '2', name: 'rem', language: 'en', category: 'UTILITY', status: 'REJECTED', rejected_reason: 'INCORRECT_CATEGORY' }] } },
  ]);
  const t = await whatsappMessaging.syncTemplates(ctx('whatsapp', { wabaId: 'W1', phoneNumberId: 'PN1' }));
  assert.deepEqual(t.map((x) => [x.name, x.status, x.rejectedReason]), [['promo', 'APPROVED', null], ['rem', 'REJECTED', 'INCORRECT_CATEGORY']]);
});
test('whatsapp: template send payload shape', async () => {
  script([{ match: '/PN1/messages', json: { messages: [{ id: 'wamid.X' }] } }]);
  const r = await whatsappMessaging.sendTemplate(ctx('whatsapp', { phoneNumberId: 'PN1' }), { to: '919876543210', name: 'promo', language: 'en', bodyParams: ['Ana', 'SAVE10'] });
  assert.equal(r.providerMessageId, 'wamid.X');
  const b = JSON.parse(calls[0].body!);
  assert.equal(b.messaging_product, 'whatsapp'); assert.equal(b.type, 'template'); assert.equal(b.template.language.code, 'en');
  assert.deepEqual(b.template.components[0], { type: 'body', parameters: [{ type: 'text', text: 'Ana' }, { type: 'text', text: 'SAVE10' }] });
});

// ── Sandbox ─────────────────────────────────────────────────────────────────
test('sandbox: deterministic ids; markers drive failure paths; transient clears on retry; no fake analytics', async () => {
  const c = ctx('sandbox');
  const ok = await sandboxAdapter.publish!(c, pub({ idempotencyKey: 'a' }));
  assert.equal(ok.providerPostId, (await sandboxAdapter.publish!(c, pub({ idempotencyKey: 'a' }))).providerPostId);
  await assert.rejects(sandboxAdapter.publish!(c, pub({ caption: 'x [[fail:transient]]', idempotencyKey: 'b' })), (e: any) => classifyProviderFailure(e.failure).failureClass === 'transient');
  assert.ok((await sandboxAdapter.publish!(c, pub({ caption: 'x [[fail:transient]]', idempotencyKey: 'b' }))).providerPostId.startsWith('sandbox_'));
  await assert.rejects(sandboxAdapter.publish!(c, pub({ caption: '[[fail:auth]]', idempotencyKey: 'c' })), (e: any) => classifyProviderFailure(e.failure).failureClass === 'auth');
  await assert.rejects(sandboxAdapter.publish!(c, pub({ caption: '[[fail:uncertain]]', idempotencyKey: 'd' })), (e: any) => classifyProviderFailure(e.failure).failureClass === 'uncertain');
  await assert.rejects(sandboxAdapter.publish!(c, pub({ caption: '[[pending]]', idempotencyKey: 'e' })), (e: any) => e instanceof ProviderPendingError);
  assert.deepEqual((await sandboxAdapter.syncInsights!(c, { from: new Date(), to: new Date() })).rows, []);
  assert.equal((await sandboxWhatsApp.syncTemplates(c)).filter((t) => t.status === 'APPROVED').length, 2);
});

// ── Registry: capabilities only ever subtract ───────────────────────────────
test('capabilities: granted scopes narrow what a connection can do', () => {
  const full = effectiveCapabilities({ provider: 'facebook', status: 'connected', scopes: ['pages_manage_posts', 'pages_messaging'] });
  assert.ok(full.includes('publish_image') && full.includes('send_reply'));
  assert.ok(!full.includes('read_insights') && !full.includes('reply_to_comment'));
});
test('capabilities: none when unhealthy, paused, disabled, or a provider has no adapter', () => {
  const base = { provider: 'instagram' as const, status: 'connected', scopes: ['instagram_content_publish'] };
  assert.ok(effectiveCapabilities(base).includes('publish_carousel'));
  assert.deepEqual(effectiveCapabilities({ ...base, status: 'needs_reauth' }), []);
  assert.deepEqual(effectiveCapabilities(base, { pausedProviders: ['instagram'] }), []);
  assert.deepEqual(effectiveCapabilities(base, { env: {} as any }), []);
  assert.deepEqual(effectiveCapabilities({ provider: 'linkedin', status: 'connected', scopes: ['w_organization_social'] }, { env: { MARKETING_PROVIDER_LINKEDIN: 'true' } as any }), []);
  // Every integration now has an adapter; what keeps one unavailable is the switch + credentials (providerEnabled), tested above.
  assert.equal(getAdapter('tiktok')?.provider, 'tiktok');
});
test('directory: only what is real is offered; the rest says why not', () => {
  const d = directory({ META_APP_ID: 'a', META_APP_SECRET: 'b', NODE_ENV: 'production' } as any);
  const by = (k: string) => d.find((x) => x.family === k)!;
  assert.equal(by('meta').available, true);
  assert.equal(by('linkedin').available, false);
  assert.match(by('linkedin').reason!, /Switched off on this server/);
  assert.ok(by('linkedin').prerequisites.length > 0);
  assert.equal(d.some((x) => x.family === 'sandbox'), false, 'sandbox hidden in production');
  const noMeta = directory({ NODE_ENV: 'development' } as any);
  assert.equal(noMeta.find((x) => x.family === 'meta')!.available, false);
  assert.match(noMeta.find((x) => x.family === 'meta')!.reason!, /not configured/);
  assert.equal(noMeta.find((x) => x.family === 'sandbox')!.sandbox, true);
});
