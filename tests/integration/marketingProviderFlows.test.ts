/** The stateful parts of the new providers on a real database: PKCE, refresh-on-use with rotating tokens, sweep ordering, a LinkedIn post through the worker. */
import assert from 'node:assert/strict';
import crypto from 'crypto';
import mongoose from 'mongoose';
import MarketingConnection from '../../src/models/MarketingConnection';
import MarketingOAuthState from '../../src/models/MarketingOAuthState';
import MarketingPublishingJob from '../../src/models/MarketingPublishingJob';
import MarketingMedia from '../../src/models/MarketingMedia';
import MarketingPost from '../../src/models/MarketingPost';
import MarketingSettings from '../../src/models/MarketingSettings';
import { adapterContext, listConnections, upsertDiscovered } from '../../src/services/marketing/connectionService';
import { handleCallback, oauthAad, startOAuth } from '../../src/services/marketing/oauthService';
import { setProviderFetch } from '../../src/services/marketing/providers/http';
import { createPost, schedulePost, validatePost } from '../../src/services/marketing/publishingService';
import { processDueJobs } from '../../src/services/marketing/publishingWorker';
import { tokenSweep } from '../../src/services/marketing/marketingJobs';
import { connectionAad, decryptToken, sha256Hex } from '../../src/services/marketing/tokenCrypto';
import { getSettings } from '../../src/services/marketing/settingsService';

const ENABLE = { TOKEN_ENCRYPTION_KEY: 't'.repeat(40), MARKETING_PROVIDER_X: 'true', X_CLIENT_ID: 'xid', X_CLIENT_SECRET: 'xs', MARKETING_PROVIDER_LINKEDIN: 'true', LINKEDIN_CLIENT_ID: 'li', LINKEDIN_CLIENT_SECRET: 'lis', API_BASE_URL: 'https://api.example.com', APP_BASE_URL: 'https://app.example.com' };
Object.assign(process.env, ENABLE);
const newId = () => new mongoose.Types.ObjectId().toString();
const actor = (ws: string) => ({ id: ws, model: 'User' as const, isOwner: true });
const ctxFor = (ws: string) => ({ workspaceId: ws, actor: actor(ws), requestId: 'req_t' });
afterEach(() => setProviderFetch(null));
type Reply = { status?: number; headers?: Record<string, string>; json?: any };
function script(route: (url: string, method: string, body: any) => Reply | undefined) {
  const seen: Array<{ url: string; method: string; body: any }> = [];
  setProviderFetch(async (url: string, init: any) => {
    seen.push({ url, method: init.method, body: init.body });
    const r = route(url, init.method, init.body); if (!r) throw new Error(`unscripted ${init.method} ${url}`);
    const status = r.status ?? 200; const h = r.headers ?? {};
    return { status, ok: status < 400, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, text: async () => (r.json !== undefined ? JSON.stringify(r.json) : '') };
  });
  return seen;
}
const xAccount = (over: any = {}) => ({ provider: 'x', providerAccountId: `X_${newId().slice(-6)}`, displayName: 'Brand on X', accountType: 'channel', accessToken: 'AT_OLD', refreshToken: 'RT_OLD', tokenExpiresAt: new Date(Date.now() + 60_000), scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access'], metadata: {}, ...over }) as any;

it('PKCE: the verifier stays on the server (encrypted, bound to the state), only its hash is sent, and the callback uses it; a disabled provider explains what it needs', async () => {
  const ws = newId();
  const off = { ...process.env }; delete process.env.MARKETING_PROVIDER_X;
  await assert.rejects(startOAuth(ws, actor(ws), 'x'), (e: any) => e.code === 'PROVIDER_NOT_ENABLED' && e.details.prerequisites.length > 0);
  process.env.MARKETING_PROVIDER_X = off.MARKETING_PROVIDER_X;
  const { authUrl } = await startOAuth(ws, actor(ws), 'x');
  const u = new URL(authUrl); const state = u.searchParams.get('state')!; const challenge = u.searchParams.get('code_challenge')!;
  assert.equal(u.origin + u.pathname, 'https://x.com/i/oauth2/authorize'); assert.equal(u.searchParams.get('code_challenge_method'), 'S256'); assert.equal(u.searchParams.get('redirect_uri'), 'https://api.example.com/api/v1/marketing/integrations/x/callback');
  const row = (await MarketingOAuthState.findOne({ stateHash: sha256Hex(state) }))!;
  assert.ok(row.codeVerifierCipher && !row.codeVerifierCipher.includes(challenge), 'the verifier is stored encrypted');
  const verifier = decryptToken(row.codeVerifierCipher!, oauthAad(sha256Hex(state)));
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), challenge, 'challenge = SHA-256(verifier)');
  // Validated by shape, not class: Node's native crypto raises its error in another realm under Jest, so `instanceof Error` is false.
  assert.throws(() => decryptToken(row.codeVerifierCipher!, oauthAad('another-state')), (e: any) => typeof e?.message === 'string' && e.message.length > 0, 'bound to this state');
  const seen = script((url, method) => {
    if (/oauth2\/token/.test(url)) return { json: { access_token: 'AT1', refresh_token: 'RT1', expires_in: 7200, scope: 'tweet.read tweet.write users.read offline.access' } };
    if (/users\/me/.test(url)) return { json: { data: { id: '77', name: 'Brand', username: 'brand' } } };
    return undefined;
  });
  const done = await handleCallback('x', { state, code: 'AUTHCODE' });
  assert.equal(done.redirectTo, 'https://app.example.com/dashboard/marketing/integrations?connected=x&count=1');
  assert.equal(new URLSearchParams(seen[0].body).get('code_verifier'), verifier, 'the token request carries the stored verifier');
  const [c] = await listConnections(ws); assert.equal(c.provider, 'x'); assert.ok(c.capabilities.includes('publish_text'));
  const stored: any = await MarketingConnection.findOne({ workspaceId: ws }).select('+accessTokenCipher +refreshTokenCipher').lean();
  const aad = connectionAad(ws, 'x', '77'); assert.equal(decryptToken(stored.accessTokenCipher, aad), 'AT1'); assert.equal(decryptToken(stored.refreshTokenCipher, aad), 'RT1');
  assert.equal((await handleCallback('x', { state, code: 'AUTHCODE' })).redirectTo.includes('error=invalid_state'), true, 'a state is single-use');
});

it('short-lived tokens are refreshed on use, and the ROTATED refresh token replaces the old one', async () => {
  const ws = newId(); const ctx = ctxFor(ws); await getSettings(ws);
  const [conn] = await upsertDiscovered(ctx, 'x', [xAccount()], null, [true]);
  const seen = script((url, _m, body) => (/oauth2\/token/.test(url) && new URLSearchParams(body).get('refresh_token') === 'RT_OLD' ? { json: { access_token: 'AT_NEW', refresh_token: 'RT_NEW', expires_in: 7200 } } : undefined));
  const ready = await adapterContext(ws, conn._id, { need: 'publish_text' });
  assert.equal(ready.ctx.accessToken, 'AT_NEW'); assert.equal(seen.length, 1);
  const after: any = await MarketingConnection.findById(conn._id).select('+accessTokenCipher +refreshTokenCipher').lean(); const aad = connectionAad(ws, 'x', after.providerAccountId);
  assert.equal(decryptToken(after.accessTokenCipher, aad), 'AT_NEW'); assert.equal(decryptToken(after.refreshTokenCipher, aad), 'RT_NEW', 'X rotates refresh tokens: the new one must be kept');
  assert.ok(after.tokenExpiresAt.getTime() > Date.now() + 3_000_000); assert.equal(after.status, 'connected');
  // a token with plenty of life is NOT refreshed on every use
  seen.length = 0; await adapterContext(ws, conn._id, { need: 'publish_text' }); assert.equal(seen.length, 0);
  // refresh refused AND the token has lapsed: ask the person to reconnect — never use a dead token
  await MarketingConnection.updateOne({ _id: conn._id }, { $set: { tokenExpiresAt: new Date(Date.now() - 1000) } });
  script((url) => (/oauth2\/token/.test(url) ? { status: 400, json: { error: 'invalid_grant', error_description: 'Value passed for the token was invalid.' } } : undefined));
  await assert.rejects(adapterContext(ws, conn._id, { need: 'publish_text' }), (e: any) => e.code === 'CONNECTION_REAUTH_REQUIRED');
  assert.equal((await MarketingConnection.findById(conn._id))!.status, 'needs_reauth');
});

it('the sweep refreshes BEFORE it expires: a just-lapsed X token with a good refresh token stays connected; one that cannot be refreshed is flagged', async () => {
  const ws = newId(); const ctx = ctxFor(ws);
  const [good] = await upsertDiscovered(ctx, 'x', [xAccount({ tokenExpiresAt: new Date(Date.now() - 5 * 60_000) })], null, [true]);
  const [bad] = await upsertDiscovered(ctx, 'x', [xAccount({ refreshToken: 'RT_DEAD', tokenExpiresAt: new Date(Date.now() - 5 * 60_000) })], null, [true]);
  script((url, _m, body) => {
    if (!/oauth2\/token/.test(url)) return undefined;
    return new URLSearchParams(body).get('refresh_token') === 'RT_OLD' ? { json: { access_token: 'AT_N', refresh_token: 'RT_N', expires_in: 7200 } } : { status: 400, json: { error: 'invalid_grant' } };
  });
  const r = await tokenSweep();
  assert.deepEqual([r.refreshed, r.expired], [1, 1]);
  assert.equal((await MarketingConnection.findById(good._id))!.status, 'connected'); assert.equal((await MarketingConnection.findById(bad._id))!.status, 'needs_reauth');
});

it('LinkedIn through the real worker: a text post is published and its id stored; a rejection is a final content failure, not a retry loop', async () => {
  const ws = newId(); const ctx = ctxFor(ws); await getSettings(ws); await MarketingSettings.updateOne({ workspaceId: ws }, { $set: { 'approval.requireForAll': false } });
  const [conn] = await upsertDiscovered(ctx, 'linkedin', [{ provider: 'linkedin', providerAccountId: '555', displayName: 'Acme Ltd', accountType: 'organization', accessToken: 'LI_TOK', tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000), scopes: ['w_organization_social'], metadata: {} } as any], null, [true]);
  let mode: 'ok' | 'dup' = 'ok';
  const seen = script((url) => (/rest\/posts$/.test(url) ? (mode === 'ok' ? { status: 201, headers: { 'x-restli-id': 'urn:li:share:42' } } : { status: 422, json: { message: 'Content is a duplicate' } }) : undefined));
  const run = async (caption: string) => {
    const p = await createPost(ctx, { title: caption, contentType: 'text', targets: [{ connectionId: String(conn._id), caption }] });
    await schedulePost(ctx, String(p._id), { scheduledAt: new Date(Date.now() + 5 * 60_000).toISOString() });
    await MarketingPublishingJob.updateMany({ postId: p._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await processDueJobs(); return (await MarketingPost.findById(p._id))!;
  };
  const ok = await run('Hello LinkedIn (launch)');
  assert.equal(ok.status, 'published'); assert.equal(ok.targets[0].providerPostId, 'urn:li:share:42');
  assert.equal(JSON.parse(seen[0].body).commentary, 'Hello LinkedIn \\(launch\\)'); assert.equal(JSON.parse(seen[0].body).author, 'urn:li:organization:555');
  mode = 'dup'; seen.length = 0;
  const dup = await run('Same text again');
  assert.equal(dup.status, 'failed'); assert.equal(seen.length, 1, 'a content rejection is not retried');
  assert.equal((await MarketingPublishingJob.findOne({ postId: dup._id }))!.status, 'dead');
  // an image cannot go to LinkedIn: validation says so with a reason, before any request is made
  const media = await MarketingMedia.create({ workspaceId: ws, storageKey: `k/${newId()}`, bucket: 'b', filename: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 100, kind: 'image', status: 'ready' });
  const img = await createPost(ctx, { title: 'img', contentType: 'image', targets: [{ connectionId: String(conn._id), caption: 'with a picture', mediaIds: [String(media._id)] }] });
  const v = await validatePost(ws, img); assert.equal(v.valid, false);
  assert.ok(v.issues.some((i) => i.severity === 'error' && /image/i.test(i.message)), JSON.stringify(v.issues));
});
