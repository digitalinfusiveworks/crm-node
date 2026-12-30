/**
 * X — text posts. OAuth 2.0 with PKCE. Built to the v2 API as documented; NOT verified live; off unless
 * MARKETING_PROVIDER_X=true with X_CLIENT_ID/X_CLIENT_SECRET set. X's API access is paid and tiered: a plan without write access
 * is reported plainly ("plan does not include this action") and never retried. Access tokens last ~2 hours, so refresh is on use.
 */
import { ProviderCapability } from '../../../config/marketing';
import { providerCall } from './http';
import { DiscoveredAccount, OAuthAdapter, ProviderHttpError, SocialProviderAdapter, TokenSet } from './types';

export const X_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'offline.access'];
const clientId = () => process.env.X_CLIENT_ID ?? '';
const clientSecret = () => process.env.X_CLIENT_SECRET ?? '';
const basic = () => ({ Authorization: `Basic ${Buffer.from(`${clientId()}:${clientSecret()}`).toString('base64')}` });
const API = 'https://api.x.com/2';
const splitScopes = (s: unknown) => String(s ?? '').split(/[ ,]+/).filter(Boolean);

/** Translate X's problem+json into the failure classes the worker understands. */
export function mapXFailure(e: unknown): never {
  if (e instanceof ProviderHttpError) {
    const m = String(e.failure.message ?? '');
    const marker = `${m} ${e.failure.reason ?? ''}`;
    if (e.failure.status === 403 && /duplicate/i.test(m)) throw new ProviderHttpError({ ...e.failure, status: 400, message: 'X rejected this as a duplicate of a recent post.' }, e.message);
    // X reports a plan without write access as 403 with reason "client-not-enrolled" / title "Client Forbidden".
    if (e.failure.status === 403 && /(client-not-enrolled|client forbidden|oauth1 app permissions|attached to a project|not (permitted|allowed) .*(tier|plan|access)|unsupported authentication)/i.test(marker)) throw new ProviderHttpError({ ...e.failure, status: 402 }, e.message);
  }
  throw e;
}

export const xOAuth: OAuthAdapter = {
  family: 'x',
  usesPkce: true,
  scopes: X_SCOPES,
  buildAuthUrl({ state, redirectUri, codeChallenge }) {
    const u = new URL('https://x.com/i/oauth2/authorize');
    u.searchParams.set('response_type', 'code'); u.searchParams.set('client_id', clientId()); u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', X_SCOPES.join(' ')); u.searchParams.set('state', state);
    if (codeChallenge) { u.searchParams.set('code_challenge', codeChallenge); u.searchParams.set('code_challenge_method', 'S256'); }
    return u.toString();
  },
  async exchangeCode({ code, redirectUri, codeVerifier }): Promise<TokenSet> {
    const r = await providerCall<{ access_token: string; refresh_token?: string; expires_in?: number; scope?: string }>(`${API}/oauth2/token`, { method: 'POST', headers: basic(), form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier, client_id: clientId() }, idempotent: true });
    return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token ?? null, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null, scopes: splitScopes(r.body.scope) };
  },
  async discoverAccounts(tokens): Promise<DiscoveredAccount[]> {
    const me = await providerCall<{ data?: { id: string; name?: string; username?: string; profile_image_url?: string } }>(`${API}/users/me`, { token: tokens.accessToken, query: { 'user.fields': 'profile_image_url,username,name' } });
    const u = me.body.data; if (!u?.id) return [];
    return [{ provider: 'x', providerAccountId: u.id, displayName: u.name || u.username || 'X account', username: u.username ?? null, avatarUrl: u.profile_image_url ?? null, accountType: 'channel', accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? null, tokenExpiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes, metadata: {} }];
  },
  /** X rotates the refresh token on every refresh: the new one MUST be stored (connectionService does). */
  async refreshToken(_accessToken, refreshToken) {
    if (!refreshToken) throw new Error('no refresh token');
    const r = await providerCall<{ access_token: string; refresh_token?: string; expires_in?: number }>(`${API}/oauth2/token`, { method: 'POST', headers: basic(), form: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId() }, idempotent: true });
    return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token ?? null, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null };
  },
};

export const xAdapter: SocialProviderAdapter = {
  provider: 'x',
  implemented: ['publish_text'],
  capabilitiesForScopes: (scopes): ProviderCapability[] => (scopes.includes('tweet.write') ? ['publish_text'] : []),
  async publish(ctx, input) {
    if (input.media.length) throw new ProviderHttpError({ status: 400, message: 'X posts with images or video are not supported yet.' });
    try {
      const r = await providerCall<{ data?: { id: string } }>(`${API}/tweets`, { method: 'POST', token: ctx.accessToken, json: { text: input.caption }, idempotent: false });
      const id = r.body?.data?.id; if (!id) throw new ProviderHttpError({ status: 502, message: 'X did not return a post id.', idempotentCall: false });
      return { providerPostId: id, providerPostUrl: `https://x.com/i/web/status/${id}` };
    } catch (e) { return mapXFailure(e); }
  },
};
