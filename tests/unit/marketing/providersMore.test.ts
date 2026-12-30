/**
 * Contract tests for LinkedIn, X, YouTube, TikTok and Google Analytics against a scripted transport. They prove the requests we
 * send match the documented shapes and that every provider error lands in the right failure class. They do NOT prove the live
 * services behave this way: that needs each provider's approved app (see docs/MARKETING_MODULE.md).
 */
import assert from 'node:assert/strict';
import { providerEnabled, PROVIDER_CEILING } from '../../../src/config/marketing';
import { setProviderFetch } from '../../../src/services/marketing/providers/http';
import { ProviderHttpError } from '../../../src/services/marketing/providers/types';
import { classifyProviderFailure } from '../../../src/services/marketing/retryRules';
import { escapeCommentary, linkedinAdapter, linkedinOAuth } from '../../../src/services/marketing/providers/linkedin';
import { mapXFailure, xAdapter, xOAuth } from '../../../src/services/marketing/providers/x';
import { youtubeAdapter, youtubeOAuth } from '../../../src/services/marketing/providers/youtube';
import { failFromBody, tiktokAdapter, tiktokOAuth } from '../../../src/services/marketing/providers/tiktok';
import { ga4Adapter, ga4OAuth } from '../../../src/services/marketing/providers/ga4';
import { directory, effectiveCapabilities, getAdapter, getOAuthAdapter } from '../../../src/services/marketing/providers/registry';
import { normalizeInsights } from '../../../src/services/marketing/metrics';

type Call = { url: string; method: string; headers: Record<string, string>; body?: any; duplex?: string };
type Reply = { status?: number; headers?: Record<string, string>; json?: any; body?: any };
function script(routes: Array<[RegExp, Reply | ((c: Call) => Reply)]>) {
  const calls: Call[] = [];
  setProviderFetch(async (url, init: any) => {
    const c: Call = { url, method: init.method, headers: init.headers ?? {}, body: init.body, duplex: init.duplex }; calls.push(c);
    const hit = routes.find(([re]) => re.test(`${init.method} ${url}`));
    if (!hit) throw new Error(`unscripted request: ${init.method} ${url}`);
    const r = typeof hit[1] === 'function' ? hit[1](c) : hit[1]; const status = r.status ?? 200; const h = r.headers ?? {};
    return { status, ok: status < 400, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, text: async () => (r.json !== undefined ? JSON.stringify(r.json) : typeof r.body === 'string' ? r.body : ''), body: r.body };
  });
  return calls;
}
afterEach(() => setProviderFetch(null));
const form = (c: Call) => Object.fromEntries(new URLSearchParams(String(c.body)));
const ctxOf = (provider: string, id = 'ACC1') => ({ accessToken: 'AT', connection: { id: 'c1', workspaceId: 'w', provider, providerAccountId: id, displayName: 'Acct', status: 'connected', scopes: [], sandbox: false } as any });
const pub = (caption: string, extra: any = {}) => ({ contentType: 'text' as const, caption, media: [], options: {}, idempotencyKey: 'idem-key-0001', ...extra });
const classify = (e: any) => classifyProviderFailure({ ...e.failure, idempotentCall: false });
const caught = async (p: Promise<any>) => p.then(() => { throw new Error('expected a rejection'); }, (e) => e);
Object.assign(process.env, { LINKEDIN_CLIENT_ID: 'li', LINKEDIN_CLIENT_SECRET: 'lis', X_CLIENT_ID: 'xid', X_CLIENT_SECRET: 'xs', TIKTOK_CLIENT_KEY: 'tk', TIKTOK_CLIENT_SECRET: 'tks', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs' });

test('enablement needs the explicit switch AND credentials; capabilities are narrowed by granted scopes; the directory says why something is off', () => {
  const base = { LINKEDIN_CLIENT_ID: 'a', LINKEDIN_CLIENT_SECRET: 'b' } as any;
  assert.equal(providerEnabled('linkedin', base), false, 'credentials alone do not switch it on');
  assert.equal(providerEnabled('linkedin', { ...base, MARKETING_PROVIDER_LINKEDIN: 'true' }), true);
  assert.equal(providerEnabled('linkedin', { MARKETING_PROVIDER_LINKEDIN: 'true' } as any), false, 'the switch alone is not enough');
  assert.equal(providerEnabled('youtube', { MARKETING_PROVIDER_YOUTUBE: 'true', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' } as any), true);
  assert.equal(providerEnabled('x', { ...base, X_CLIENT_ID: 'a', X_CLIENT_SECRET: 'b', MARKETING_PROVIDER_X: 'true' }), true);
  assert.equal(providerEnabled('linkedin', { ...base, MARKETING_PROVIDER_LINKEDIN: 'false' }), false);
  const on = { MARKETING_PROVIDER_LINKEDIN: 'true', LINKEDIN_CLIENT_ID: 'a', LINKEDIN_CLIENT_SECRET: 'b' } as any;
  const dir = directory({} as any); const li = dir.find((d) => d.family === 'linkedin')!;
  assert.equal(li.available, false); assert.match(li.reason!, /Switched off on this server\. Set MARKETING_PROVIDER_LINKEDIN=true/); assert.ok(li.prerequisites.length);
  assert.equal(directory(on).find((d) => d.family === 'linkedin')!.available, true);
  assert.match(directory({ MARKETING_PROVIDER_X: 'true' } as any).find((d) => d.family === 'x')!.reason!, /credentials are not configured/);
  for (const f of ['linkedin', 'x', 'youtube', 'tiktok', 'google_analytics'] as const) { assert.ok(getAdapter(f), f); assert.ok(getOAuthAdapter(f), f); }
  const caps = (provider: any, scopes: string[]) => effectiveCapabilities({ provider, scopes, status: 'connected' }, { env: { [`MARKETING_PROVIDER_${provider.toUpperCase()}`]: 'true', LINKEDIN_CLIENT_ID: 'a', LINKEDIN_CLIENT_SECRET: 'b', X_CLIENT_ID: 'a', X_CLIENT_SECRET: 'b', TIKTOK_CLIENT_KEY: 'a', TIKTOK_CLIENT_SECRET: 'b', GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b' } as any });
  assert.deepEqual(caps('linkedin', ['w_organization_social']), ['publish_text']); assert.deepEqual(caps('linkedin', ['r_organization_social']), []);
  assert.deepEqual(caps('x', ['tweet.read']), [], 'read-only X access cannot post'); assert.deepEqual(caps('x', ['tweet.write']), ['publish_text']);
  assert.deepEqual(caps('tiktok', ['video.upload']), [], 'draft-only access is not direct posting'); assert.deepEqual(caps('tiktok', ['video.publish']), ['publish_video']);
  assert.deepEqual(caps('youtube', ['https://www.googleapis.com/auth/youtube.readonly']), []); assert.deepEqual(caps('youtube', ['https://www.googleapis.com/auth/youtube.upload']), ['publish_video']);
  assert.deepEqual(caps('google_analytics', ['https://www.googleapis.com/auth/analytics.readonly']), ['read_insights']);
  assert.deepEqual(PROVIDER_CEILING.linkedin, ['publish_text']); assert.ok(!PROVIDER_CEILING.x.includes('publish_image' as any));
});

test('LinkedIn: consent URL, token exchange, organisation discovery, text post with escaped markup, and no media', async () => {
  const u = new URL(linkedinOAuth.buildAuthUrl({ state: 'S', redirectUri: 'https://api/cb' }));
  assert.equal(u.origin + u.pathname, 'https://www.linkedin.com/oauth/v2/authorization'); assert.equal(u.searchParams.get('client_id'), 'li'); assert.equal(u.searchParams.get('scope'), 'w_organization_social r_organization_social rw_organization_admin'); assert.equal(u.searchParams.get('state'), 'S');
  const calls = script([
    [/POST .*oauth\/v2\/accessToken/, { json: { access_token: 'LI_TOK', expires_in: 5184000, refresh_token: 'LI_REF', scope: 'w_organization_social,r_organization_social' } }],
    [/GET .*rest\/organizationAcls/, { json: { elements: [{ organization: 'urn:li:organization:111' }, { organization: 'urn:li:organization:222' }, { organization: 'urn:li:organization:111' }] } }],
    [/GET .*rest\/organizations\/111/, { json: { localizedName: 'Acme Ltd', vanityName: 'acme' } }],
    [/GET .*rest\/organizations\/222/, { status: 403, json: { message: 'no access' } }],
    [/POST .*rest\/posts/, { status: 201, headers: { 'x-restli-id': 'urn:li:share:999' } }],
  ]);
  const t = await linkedinOAuth.exchangeCode({ code: 'CODE', redirectUri: 'https://api/cb' });
  assert.deepEqual(form(calls[0]), { grant_type: 'authorization_code', code: 'CODE', redirect_uri: 'https://api/cb', client_id: 'li', client_secret: 'lis' });
  assert.deepEqual(t.scopes, ['w_organization_social', 'r_organization_social']); assert.equal(t.refreshToken, 'LI_REF');
  const accts = await linkedinOAuth.discoverAccounts(t);
  assert.deepEqual(accts.map((a) => [a.providerAccountId, a.displayName, a.accountType]), [['111', 'Acme Ltd', 'organization'], ['222', 'Organisation 222', 'organization']], 'de-duplicated; a name lookup that fails does not lose the account');
  const acl = calls.find((c) => /organizationAcls/.test(c.url))!; assert.match(acl.url, /role=ADMINISTRATOR/); assert.equal(acl.headers['X-Restli-Protocol-Version'], '2.0.0'); assert.match(acl.headers['LinkedIn-Version'], /^\d{6}$/); assert.equal(acl.headers.Authorization, 'Bearer LI_TOK');
  const r = await linkedinAdapter.publish!(ctxOf('linkedin', '111'), pub('Launch (v2) #news @team'));
  const post = JSON.parse(calls[calls.length - 1].body); assert.equal(post.author, 'urn:li:organization:111'); assert.equal(post.lifecycleState, 'PUBLISHED'); assert.equal(post.visibility, 'PUBLIC');
  assert.equal(post.commentary, 'Launch \\(v2\\) \\#news \\@team', 'reserved characters are escaped');
  assert.deepEqual(r, { providerPostId: 'urn:li:share:999', providerPostUrl: 'https://www.linkedin.com/feed/update/urn:li:share:999' });
  assert.equal(escapeCommentary('a|b{c}[d]<e>*_~\\'), 'a\\|b\\{c\\}\\[d\\]\\<e\\>\\*\\_\\~\\\\');
  const e = await caught(linkedinAdapter.publish!(ctxOf('linkedin'), pub('x', { media: [{ url: 'https://m', kind: 'image', mimeType: 'image/jpeg' }] })));
  assert.equal(e.failure.status, 400);
  script([[/POST .*rest\/posts/, { status: 422, json: { message: 'Content is a duplicate' } }]]);
  assert.equal(classify(await caught(linkedinAdapter.publish!(ctxOf('linkedin'), pub('dup')))).failureClass, 'validation');
});

test('X: PKCE consent URL, Basic-auth token exchange with the verifier, rotating refresh, a text post, and plan/duplicate errors classed correctly', async () => {
  const u = new URL(xOAuth.buildAuthUrl({ state: 'S', redirectUri: 'https://api/cb', codeChallenge: 'CHAL' }));
  assert.equal(u.searchParams.get('code_challenge'), 'CHAL'); assert.equal(u.searchParams.get('code_challenge_method'), 'S256'); assert.equal(xOAuth.usesPkce, true);
  assert.ok(u.searchParams.get('scope')!.split(' ').includes('offline.access'), 'needed to receive a refresh token');
  const calls = script([
    [/POST .*2\/oauth2\/token/, (c) => (form(c).grant_type === 'refresh_token' ? { json: { access_token: 'AT2', refresh_token: 'RT2', expires_in: 7200 } } : { json: { access_token: 'AT1', refresh_token: 'RT1', expires_in: 7200, scope: 'tweet.read tweet.write users.read offline.access' } })],
    [/GET .*2\/users\/me/, { json: { data: { id: '42', name: 'Brand', username: 'brand', profile_image_url: 'https://img' } } }],
    [/POST .*2\/tweets/, { status: 201, json: { data: { id: '1234567890' } } }],
  ]);
  const t = await xOAuth.exchangeCode({ code: 'C', redirectUri: 'https://api/cb', codeVerifier: 'VERIFIER' });
  assert.equal(calls[0].headers.Authorization, `Basic ${Buffer.from('xid:xs').toString('base64')}`); assert.equal(form(calls[0]).code_verifier, 'VERIFIER'); assert.deepEqual(t.scopes, ['tweet.read', 'tweet.write', 'users.read', 'offline.access']);
  const [acct] = await xOAuth.discoverAccounts(t); assert.deepEqual([acct.providerAccountId, acct.username, acct.accountType], ['42', 'brand', 'channel']);
  const rf = await xOAuth.refreshToken!('AT1', 'RT1'); assert.deepEqual([rf.accessToken, rf.refreshToken], ['AT2', 'RT2']); assert.equal(form(calls[calls.length - 1]).refresh_token, 'RT1');
  await assert.rejects(xOAuth.refreshToken!('AT1', null));
  const r = await xAdapter.publish!(ctxOf('x'), pub('Hello world')); assert.deepEqual(JSON.parse(calls[calls.length - 1].body), { text: 'Hello world' }); assert.equal(r.providerPostUrl, 'https://x.com/i/web/status/1234567890');
  const fails = async (status: number, json: any) => { script([[/POST .*2\/tweets/, { status, json }]]); return classify(await caught(xAdapter.publish!(ctxOf('x'), pub('t')))); };
  assert.equal((await fails(403, { title: 'Forbidden', detail: 'You are not permitted to create a Tweet with duplicate content.' })).failureClass, 'validation', 'a duplicate is a content problem, not a permission problem');
  const plan = await fails(403, { title: 'Client Forbidden', detail: 'When authenticating requests to the Twitter API v2 endpoints, you must use keys and tokens from a developer App that is attached to a Project.', reason: 'client-not-enrolled', required_enrollment: 'Standard Basic', type: 'https://api.twitter.com/2/problems/client-forbidden' });
  assert.equal(plan.failureClass, 'permanent'); assert.match(plan.safeMessage, /plan or API tier/);
  assert.equal((await fails(429, { title: 'Too Many Requests' })).failureClass, 'rate_limit'); assert.equal((await fails(401, { title: 'Unauthorized' })).failureClass, 'auth');
  assert.equal((await fails(500, {})).failureClass, 'uncertain', 'a 5xx on a post may have gone out');
  assert.equal(xAdapter.capabilitiesForScopes(['tweet.read']).length, 0);
  assert.throws(() => mapXFailure(new Error('other')), /other/);
});

test('YouTube: channel discovery; a streamed resumable upload (session → PUT of the same stream); private by default; quota is a limit, not a permission error', async () => {
  const vid = { url: 'https://s3.example/video.mp4?sig=x', kind: 'video' as const, mimeType: 'video/mp4' };
  const calls = script([
    [/GET https:\/\/www\.googleapis\.com\/youtube\/v3\/channels/, { json: { items: [{ id: 'UC1', snippet: { title: 'My Channel', customUrl: '@mine', thumbnails: { default: { url: 'https://t' } } } }] } }],
    [/GET https:\/\/s3\.example\/video\.mp4/, { headers: { 'content-length': '5000', 'content-type': 'video/mp4' }, body: 'STREAM-OBJECT' }],
    [/POST https:\/\/www\.googleapis\.com\/upload\/youtube\/v3\/videos/, { headers: { location: 'https://upload.googleapis.com/session/abc' } }],
    [/PUT https:\/\/upload\.googleapis\.com\/session\/abc/, { json: { id: 'VID123' } }],
  ]);
  const [ch] = await youtubeOAuth.discoverAccounts({ accessToken: 'T', refreshToken: 'R', scopes: [] });
  assert.deepEqual([ch.providerAccountId, ch.displayName, ch.refreshToken], ['UC1', 'My Channel', 'R']); assert.match(calls[0].url, /mine=true/);
  const refs: string[] = [];
  const r = await youtubeAdapter.publish!(ctxOf('youtube'), pub('My title line\nThe description', { contentType: 'video', media: [vid], onRequestRef: async (x: string) => { refs.push(x); } }));
  const init = calls.find((c) => c.method === 'POST')!;
  assert.match(init.url, /uploadType=resumable/); assert.match(init.url, /part=snippet%2Cstatus|part=snippet,status/); assert.equal(init.headers['X-Upload-Content-Length'], '5000'); assert.equal(init.headers['X-Upload-Content-Type'], 'video/mp4');
  const meta = JSON.parse(init.body); assert.equal(meta.snippet.title, 'My title line'); assert.equal(meta.status.privacyStatus, 'private'); assert.equal(meta.status.selfDeclaredMadeForKids, false);
  const put = calls.find((c) => c.method === 'PUT')!;
  assert.equal(put.body, 'STREAM-OBJECT', 'the same stream is piped through, never buffered into a string by us'); assert.equal(put.headers['Content-Length'], '5000'); assert.equal(put.headers.Authorization, undefined, 'the session URL is the credential for the upload step');
  assert.deepEqual(refs, ['https://upload.googleapis.com/session/abc']); assert.deepEqual(r, { providerPostId: 'VID123', providerPostUrl: 'https://www.youtube.com/watch?v=VID123' });
  calls.length = 0; await youtubeAdapter.publish!(ctxOf('youtube'), pub('x', { contentType: 'video', media: [vid], options: { privacy: 'public', title: 'Custom title' } }));
  const m2 = JSON.parse(calls.find((c) => c.method === 'POST')!.body); assert.deepEqual([m2.snippet.title, m2.status.privacyStatus], ['Custom title', 'public']);
  const noMedia = await caught(youtubeAdapter.publish!(ctxOf('youtube'), pub('x'))); assert.equal(noMedia.failure.status, 400);
  script([[/GET https:\/\/s3/, { headers: { 'content-length': '10' }, body: 'x' }], [/POST .*upload\/youtube/, { status: 403, json: { error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } } }]]);
  const quota = classify(await caught(youtubeAdapter.publish!(ctxOf('youtube'), pub('x', { contentType: 'video', media: [vid] })))); assert.equal(quota.failureClass, 'rate_limit'); assert.equal(quota.retryable, true);
  script([[/GET https:\/\/s3/, { headers: { 'content-length': '10' }, body: 'x' }], [/POST .*upload\/youtube/, { status: 403, json: { error: { message: 'forbidden', errors: [{ reason: 'forbidden' }] } } }]]);
  assert.equal(classify(await caught(youtubeAdapter.publish!(ctxOf('youtube'), pub('x', { contentType: 'video', media: [vid] })))).failureClass, 'permission');
  script([[/GET https:\/\/s3/, { headers: { 'content-length': '10' }, body: 'x' }], [/POST .*upload\/youtube/, { headers: {} }]]);
  assert.equal(classify(await caught(youtubeAdapter.publish!(ctxOf('youtube'), pub('x', { contentType: 'video', media: [vid] })))).failureClass, 'uncertain', 'no session opened: do not guess');
  const u = new URL(youtubeOAuth.buildAuthUrl({ state: 'S', redirectUri: 'r' })); assert.equal(u.searchParams.get('access_type'), 'offline'); assert.equal(u.searchParams.get('prompt'), 'consent');
});

test('TikTok: private until audited, visibility checked against the creator\'s options, single-chunk upload with Content-Range, 200-with-error bodies mapped', async () => {
  assert.equal(new URL(tiktokOAuth.buildAuthUrl({ state: 'S', redirectUri: 'r', codeChallenge: 'CH' })).searchParams.get('code_challenge'), 'CH');
  const vid = { url: 'https://s3.example/clip.mp4?sig', kind: 'video' as const, mimeType: 'video/mp4' };
  const routes = (status = 'PUBLISH_COMPLETE', privacyOptions = ['SELF_ONLY', 'PUBLIC_TO_EVERYONE'], size = '4000'): Array<[RegExp, Reply | ((c: Call) => Reply)]> => [
    [/POST .*creator_info\/query/, { json: { data: { privacy_level_options: privacyOptions }, error: { code: 'ok' } } }],
    [/GET https:\/\/s3/, { headers: { 'content-length': size }, body: 'STREAM' }],
    [/POST .*video\/init/, { json: { data: { publish_id: 'PUB1', upload_url: 'https://upload.tiktok/u1' }, error: { code: 'ok' } } }],
    [/PUT https:\/\/upload\.tiktok\/u1/, { status: 201 }],
    [/POST .*status\/fetch/, { json: { data: status === 'FAILED' ? { status, fail_reason: 'video_pull_failed' } : { status, publicaly_available_post_id: [777] }, error: { code: 'ok' } } }],
  ];
  delete process.env.TIKTOK_APP_AUDITED;
  let calls = script(routes());
  const r = await tiktokAdapter.publish!(ctxOf('tiktok'), pub('A caption', { contentType: 'video', media: [vid], options: { privacy: 'public' } }));
  const init = JSON.parse(calls.find((c) => /video\/init/.test(c.url))!.body);
  assert.equal(init.post_info.privacy_level, 'SELF_ONLY', 'an unaudited app can only post privately, whatever was asked'); assert.deepEqual(init.source_info, { source: 'FILE_UPLOAD', video_size: 4000, chunk_size: 4000, total_chunk_count: 1 });
  const put = calls.find((c) => c.method === 'PUT')!; assert.equal(put.headers['Content-Range'], 'bytes 0-3999/4000'); assert.equal(put.body, 'STREAM'); assert.equal(put.headers['Content-Length'], '4000');
  assert.deepEqual(r, { providerPostId: '777', providerPostUrl: null });
  process.env.TIKTOK_APP_AUDITED = 'true';
  try {
    calls = script(routes()); await tiktokAdapter.publish!(ctxOf('tiktok'), pub('c', { contentType: 'video', media: [vid], options: { privacy: 'public' } }));
    assert.equal(JSON.parse(calls.find((c) => /video\/init/.test(c.url))!.body).post_info.privacy_level, 'PUBLIC_TO_EVERYONE');
    script(routes('PUBLISH_COMPLETE', ['SELF_ONLY']));
    assert.match((await caught(tiktokAdapter.publish!(ctxOf('tiktok'), pub('c', { contentType: 'video', media: [vid], options: { privacy: 'public' } })))).failure.message, /does not allow that visibility/);
  } finally { delete process.env.TIKTOK_APP_AUDITED; }
  script(routes('PUBLISH_COMPLETE', ['SELF_ONLY'], String(65 * 1024 * 1024)));
  assert.match((await caught(tiktokAdapter.publish!(ctxOf('tiktok'), pub('c', { contentType: 'video', media: [vid] })))).failure.message, /over 64 MB/);
  script(routes('FAILED')); const failed = await caught(tiktokAdapter.publish!(ctxOf('tiktok'), pub('c', { contentType: 'video', media: [vid] })));
  assert.equal(classify(failed).failureClass, 'validation'); assert.match(failed.failure.message, /video_pull_failed/);
  script(routes('PROCESSING_UPLOAD')); assert.equal((await tiktokAdapter.publish!(ctxOf('tiktok'), pub('c', { contentType: 'video', media: [vid] }))).providerPostId, 'PUB1', 'still processing: report the publish id');
  for (const [code, cls] of [['access_token_invalid', 'auth'], ['scope_not_authorized', 'permission'], ['rate_limit_exceeded', 'rate_limit'], ['spam_risk_too_many_posts', 'rate_limit'], ['invalid_params', 'validation']] as const) {
    try { failFromBody({ error: { code, message: 'm' } }); assert.fail('should throw'); } catch (e: any) { assert.equal(classify(e).failureClass, cls, code); }
  }
  assert.doesNotThrow(() => failFromBody({ error: { code: 'ok' } })); assert.doesNotThrow(() => failFromBody({}));
  calls = script([[/POST .*status\/fetch/, { json: { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [5] }, error: { code: 'ok' } } }]]);
  assert.deepEqual(await tiktokAdapter.checkPublishStatus!(ctxOf('tiktok'), 'PUB1'), { state: 'published', providerPostId: '5' }); assert.deepEqual(await tiktokAdapter.checkPublishStatus!(ctxOf('tiktok'), null), { state: 'unknown' });
  const rf = (() => { script([[/POST .*oauth\/token/, { json: { access_token: 'N', refresh_token: 'NR', expires_in: 86400 } }]]); return tiktokOAuth.refreshToken!('A', 'R'); })(); assert.deepEqual((await rf).refreshToken, 'NR');
});

test('Google Analytics: one connection per property; daily report parsed into sessions/users/conversions; older properties fall back and say what was unavailable', async () => {
  script([[/GET .*analyticsadmin\.googleapis\.com\/v1beta\/accountSummaries/, { json: { accountSummaries: [{ displayName: 'Acme', propertySummaries: [{ property: 'properties/111', displayName: 'Web' }, { property: 'properties/222', displayName: 'App' }, { property: 'bad' }] }] } }]]);
  const accts = await ga4OAuth.discoverAccounts({ accessToken: 'T', scopes: [] });
  assert.deepEqual(accts.map((a) => [a.providerAccountId, a.displayName, a.accountType]), [['111', 'Web (Acme)', 'property'], ['222', 'App (Acme)', 'property']]);
  const range = { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-03T00:00:00Z') };
  const rows = (names: string[]) => [{ dimensionValues: [{ value: '20261101' }], metricValues: names.map((_, i) => ({ value: String(10 * (i + 1)) })) }, { dimensionValues: [{ value: '20261102' }], metricValues: names.map((_, i) => ({ value: String(i + 1) })) }];
  let calls = script([[/POST .*properties\/111:runReport/, (c) => { const ms = JSON.parse(c.body).metrics.map((m: any) => m.name); return { json: { rows: rows(ms) } }; }]]);
  let out = await ga4Adapter.syncInsights!(ctxOf('google_analytics', '111'), range);
  const req = JSON.parse(calls[0].body); assert.deepEqual(req.dateRanges, [{ startDate: '2026-11-01', endDate: '2026-11-03' }]); assert.deepEqual(req.dimensions, [{ name: 'date' }]); assert.deepEqual(req.metrics.map((m: any) => m.name), ['sessions', 'totalUsers', 'keyEvents']);
  assert.deepEqual(out.rows[0], { field: 'sessions', value: 10, date: '2026-11-01' }); assert.equal(out.rows.length, 6); assert.deepEqual(out.unavailable, []); assert.equal(calls[0].headers.Authorization, 'Bearer AT');
  const norm = normalizeInsights('google_analytics', out.rows); assert.deepEqual(norm.unmapped, []); assert.deepEqual(norm.days[0].metrics, { sessions: 10, users: 20, conversions: 30 });
  calls = script([[/POST .*runReport/, (c) => { const ms = JSON.parse(c.body).metrics.map((m: any) => m.name); return ms.includes('keyEvents') ? { status: 400, json: { error: { message: 'Field keyEvents is not a valid metric' } } } : { json: { rows: rows(ms) } }; }]]);
  out = await ga4Adapter.syncInsights!(ctxOf('google_analytics', '111'), range);
  assert.equal(calls.length, 2); assert.deepEqual(JSON.parse(calls[1].body).metrics.map((m: any) => m.name), ['sessions', 'totalUsers', 'conversions']); assert.deepEqual(out.unavailable, ['keyEvents']);
  calls = script([[/POST .*runReport/, (c) => { const ms = JSON.parse(c.body).metrics.map((m: any) => m.name); return ms.length === 3 ? { status: 400, json: { error: { message: 'invalid' } } } : { json: { rows: rows(ms) } }; }]]);
  out = await ga4Adapter.syncInsights!(ctxOf('google_analytics', '111'), range); assert.deepEqual(out.unavailable, ['keyEvents', 'conversions']); assert.deepEqual([...new Set(out.rows.map((r) => r.field))], ['sessions', 'totalUsers'], 'a metric the property refuses is reported, never invented');
  script([[/POST .*runReport/, { status: 403, json: { error: { message: 'no access', errors: [{ reason: 'forbidden' }] } } }]]);
  assert.equal(classify(await caught(ga4Adapter.syncInsights!(ctxOf('google_analytics', '111'), range))).failureClass, 'permission');
  script([[/POST .*runReport/, { status: 429, json: { error: { message: 'quota' } } }]]); assert.equal(classify(await caught(ga4Adapter.syncInsights!(ctxOf('google_analytics', '111'), range))).failureClass, 'rate_limit');
  assert.equal(ga4Adapter.publish, undefined, 'read-only');
});

test('the HTTP layer streams uploads (duplex half) but keeps JSON/form calls as plain strings, and carries an error body\'s reason', async () => {
  const calls = script([[/PUT .*up/, { json: { ok: 1 } }], [/POST .*json/, { json: { ok: 1 } }], [/POST .*bad/, { status: 403, json: { error: { message: 'x', errors: [{ reason: 'quotaExceeded' }] } } }]]);
  const { providerCall } = await import('../../../src/services/marketing/providers/http');
  await providerCall('https://h/up', { method: 'PUT', rawBody: { fake: 'stream' } }); await providerCall('https://h/up', { method: 'PUT', rawBody: Buffer.from('b') }); await providerCall('https://h/json', { json: { a: 1 } });
  assert.equal(calls[0].duplex, 'half'); assert.equal(calls[1].duplex, undefined, 'bytes need no duplex'); assert.equal(calls[2].duplex, undefined); assert.equal(typeof calls[2].body, 'string');
  const e: any = await caught(providerCall('https://h/bad', { json: {} })); assert.equal(e.failure.reason, 'quotaExceeded');
  assert.equal(classifyProviderFailure({ status: 402, message: 'plan' }).failureClass, 'permanent'); assert.match(classifyProviderFailure({ status: 402 }).safeMessage, /plan or API tier/);
  assert.ok(e instanceof ProviderHttpError);
});
