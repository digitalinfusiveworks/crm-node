import { publicApiUrl, publicAppUrl } from '../../config/publicUrls';
import crypto from 'crypto';
import MarketingOAuthState from '../../models/MarketingOAuthState';
import { LIMITS, OAuthFamily, OAUTH_FAMILY_PROVIDERS, familyEnabled, isOAuthFamily, providerEnabled } from '../../config/marketing';
import { Actor } from './http';
import { MarketingError, fail } from './errors';
import { auditCtx, recordAudit } from './auditService';
import { upsertDiscovered } from './connectionService';
import { getOAuthAdapter, pendingInfo } from './providers/registry';
import { PROVIDER_INFO } from './providers/pending';
import { sandboxAdapter } from './providers/sandbox';
import { randomToken, sha256Hex, decryptToken, encryptToken } from './tokenCrypto';
import { DiscoveredAccount } from './providers/types';

/**
 * OAuth (handover §8). The browser never sees a code exchange, a secret or a token:
 *   start     → we mint a random `state`, store only its HASH bound to {user, workspace, family}, 10-minute expiry
 *   callback  → single-use claim of that state (atomic) → exchange the code server-side → discover accounts
 *               → store encrypted tokens → send the person back to OUR integrations screen
 * The final redirect target is built from server configuration only — never from a request parameter —
 * so the callback cannot be used as an open redirect.
 */
export const REQUIRED_SCOPES: Partial<Record<OAuthFamily, string[]>> = {
  meta: ['pages_show_list'],
  whatsapp: ['whatsapp_business_management'],
  linkedin: ['w_organization_social'],
  x: ['tweet.write'],
  tiktok: ['video.publish'],
  youtube: ['https://www.googleapis.com/auth/youtube.upload'],
  google_analytics: ['https://www.googleapis.com/auth/analytics.readonly'],
};
export const oauthAad = (stateHash: string) => `mkt-oauth:${stateHash}`;

const apiBase = () => publicApiUrl(process.env.OAUTH_REDIRECT_BASE_URL);
const appBase = () => publicAppUrl();
export const redirectUriFor = (family: OAuthFamily) => `${apiBase()}/api/v1/marketing/integrations/${family}/callback`;
const integrationsUrl = (qs: Record<string, string>) => `${appBase()}/dashboard/marketing/integrations?${new URLSearchParams(qs).toString()}`;

export async function startOAuth(workspaceId: string, actor: Actor, familyRaw: string, opts: { reconnectConnectionId?: string | null } = {}): Promise<{ authUrl: string; expiresInSeconds: number }> {
  if (!isOAuthFamily(familyRaw)) return fail('VALIDATION_ERROR', 'Unknown integration.', { field: 'provider' });
  const family = familyRaw;
  if (!familyEnabled(family)) return fail('PROVIDER_NOT_ENABLED', 'This integration is not configured on this server.', { prerequisites: PROVIDER_INFO.find((p) => OAUTH_FAMILY_PROVIDERS[family].includes(p.provider))?.prerequisites ?? [] });
  const adapter = getOAuthAdapter(family);
  if (!adapter) return fail('PROVIDER_NOT_ENABLED', 'This integration is not available yet.');

  const state = randomToken(32);
  // PKCE (X, TikTok): the verifier stays on the server, encrypted and bound to this state; only its hash goes to the browser.
  const verifier = adapter.usesPkce ? randomToken(48) : null;
  const codeChallenge = verifier ? crypto.createHash('sha256').update(verifier).digest('base64url') : undefined;
  await MarketingOAuthState.create({
    stateHash: sha256Hex(state), workspaceId, userId: actor.id, userModel: actor.model, family,
    codeVerifierCipher: verifier ? encryptToken(verifier, oauthAad(sha256Hex(state))) : null,
    reconnectConnectionId: opts.reconnectConnectionId || null, expiresAt: new Date(Date.now() + LIMITS.OAUTH_STATE_TTL_MS),
  });
  return { authUrl: adapter.buildAuthUrl({ state, redirectUri: redirectUriFor(family), codeChallenge }), expiresInSeconds: LIMITS.OAUTH_STATE_TTL_MS / 1000 };
}

/** Never throws: every outcome is a redirect back to the app with a SAFE error code. */
export async function handleCallback(familyRaw: string, query: Record<string, any>): Promise<{ redirectTo: string }> {
  const bad = (code: string) => ({ redirectTo: integrationsUrl({ error: code }) });
  try {
    if (!isOAuthFamily(familyRaw)) return bad('unknown_integration');
    const family = familyRaw;
    const state = typeof query.state === 'string' ? query.state : '';
    if (!state || state.length > 200) return bad('invalid_state');

    // Atomic single-use claim: a replayed callback finds nothing.
    const claimed = await MarketingOAuthState.findOneAndUpdate({ stateHash: sha256Hex(state), usedAt: null, expiresAt: { $gt: new Date() } }, { $set: { usedAt: new Date() } }, { returnDocument: 'after' });
    if (!claimed) return bad('invalid_state');
    // Callback-confusion defence: the state was issued for one family; it cannot complete another.
    if (claimed.family !== family) return bad('invalid_state');
    const ws = String(claimed.workspaceId);
    const actor: Actor = { id: String(claimed.userId), model: claimed.userModel, isOwner: claimed.userModel === 'User' };
    const ctx = { workspaceId: ws, actor, requestId: null };

    if (query.error) { await recordAudit(ctx, 'connection.oauth_denied', 'connection', null, { family, reason: String(query.error).slice(0, 60) }); return bad('access_denied'); }
    const code = typeof query.code === 'string' ? query.code : '';
    if (!code || code.length > 2000) return bad('missing_code');
    const adapter = getOAuthAdapter(family);
    if (!adapter || !familyEnabled(family)) return bad('not_available');

    const tokens = await adapter.exchangeCode({ code, redirectUri: redirectUriFor(family), codeVerifier: claimed.codeVerifierCipher ? decryptToken(claimed.codeVerifierCipher, oauthAad(sha256Hex(state))) : undefined });
    const missing = (REQUIRED_SCOPES[family] ?? []).filter((s) => !tokens.scopes.includes(s));
    if (missing.length) { await recordAudit(ctx, 'connection.oauth_scope_missing', 'connection', null, { family, missing }); return bad('permission_missing'); }

    const accounts = await adapter.discoverAccounts(tokens);
    if (!accounts.length) return bad('no_accounts');
    const subscribed: boolean[] = [];
    for (const a of accounts) subscribed.push(adapter.subscribeWebhooks ? await adapter.subscribeWebhooks(a, tokens) : true);
    const saved = await upsertDiscovered(ctx, family, accounts, tokens, subscribed);
    return { redirectTo: integrationsUrl({ connected: family, count: String(saved.length) }) };
  } catch (err: any) {
    const code = err instanceof MarketingError ? err.code.toLowerCase() : 'connection_failed';
    console.error('[marketing/oauth] callback failed', familyRaw, err instanceof MarketingError ? err.code : err?.message);
    return bad(code);
  }
}

/** Sandbox "connect": no OAuth, no network — creates a clearly-labelled sandbox account. */
export async function connectSandbox(req: Parameters<typeof auditCtx>[0]) {
  if (!providerEnabled('sandbox')) return fail('PROVIDER_NOT_ENABLED', 'The sandbox is switched off on this server.');
  const ctx = auditCtx(req);
  const n = Math.random().toString(36).slice(2, 6);
  const accounts: DiscoveredAccount[] = [{
    provider: 'sandbox', providerAccountId: `sandbox_${ctx.workspaceId}_${n}`, displayName: `Sandbox account ${n.toUpperCase()}`, username: `sandbox_${n}`, accountType: 'channel' as any,
    accessToken: `sandbox-${randomToken(12)}`, tokenExpiresAt: null, scopes: sandboxAdapter.capabilitiesForScopes([]).map((c) => `sandbox:${c}`), metadata: { note: 'Nothing is published externally.' },
  }];
  // The sandbox accepts every capability regardless of scope names.
  return upsertDiscovered(ctx, 'sandbox', accounts, null, [true]);
}
