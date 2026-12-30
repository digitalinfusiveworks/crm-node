/** Google OAuth shared by YouTube and Google Analytics: one consent screen, one token endpoint, one refresh flow. */
import { providerCall } from './http';
import { TokenSet } from './types';

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const clientId = () => process.env.GOOGLE_CLIENT_ID ?? '';
const clientSecret = () => process.env.GOOGLE_CLIENT_SECRET ?? '';
export const splitScopes = (s: unknown): string[] => String(s ?? '').split(/[ ,]+/).filter(Boolean);

export function googleAuthUrl(p: { state: string; redirectUri: string; scopes: string[] }): string {
  const u = new URL(AUTH);
  u.searchParams.set('client_id', clientId()); u.searchParams.set('redirect_uri', p.redirectUri); u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', p.scopes.join(' ')); u.searchParams.set('state', p.state);
  u.searchParams.set('access_type', 'offline'); u.searchParams.set('prompt', 'consent'); u.searchParams.set('include_granted_scopes', 'true');
  return u.toString();
}

export async function googleExchange(code: string, redirectUri: string): Promise<TokenSet> {
  const r = await providerCall<{ access_token: string; expires_in?: number; refresh_token?: string; scope?: string }>(TOKEN, { method: 'POST', form: { code, client_id: clientId(), client_secret: clientSecret(), redirect_uri: redirectUri, grant_type: 'authorization_code' }, idempotent: true });
  return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token ?? null, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null, scopes: splitScopes(r.body.scope) };
}

/** Google access tokens last about an hour; the refresh token (kept encrypted) mints a new one. */
export async function googleRefresh(refreshToken: string | null | undefined): Promise<{ accessToken: string; refreshToken?: string | null; expiresAt: Date | null }> {
  if (!refreshToken) throw new Error('no refresh token');
  const r = await providerCall<{ access_token: string; expires_in?: number; refresh_token?: string }>(TOKEN, { method: 'POST', form: { refresh_token: refreshToken, client_id: clientId(), client_secret: clientSecret(), grant_type: 'refresh_token' }, idempotent: true });
  return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token ?? undefined, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null };
}
