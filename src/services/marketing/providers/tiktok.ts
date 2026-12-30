/**
 * TikTok — direct video post through the Content Posting API (FILE_UPLOAD, single chunk, up to 64 MB). OAuth with PKCE. Built to the
 * documented API; NOT verified live; off unless MARKETING_PROVIDER_TIKTOK=true with TIKTOK_CLIENT_KEY/SECRET set.
 *
 * Restriction surfaced BEFORE posting: until the TikTok app passes TikTok's audit, every post is private (SELF_ONLY). Set
 * TIKTOK_APP_AUDITED=true only after the audit is approved. The chosen visibility is checked against what TikTok says this creator
 * may use. TikTok reports many failures as HTTP 200 with an error body; those are mapped to real failures here.
 * Limit: processing finishes after our request, so we poll briefly; a later TikTok-side rejection is not seen.
 */
import { ProviderCapability } from '../../../config/marketing';
import { providerCall, providerStream } from './http';
import { DiscoveredAccount, OAuthAdapter, ProviderHttpError, PublishStatusCheck, SocialProviderAdapter, TokenSet } from './types';

export const TIKTOK_SCOPES = ['user.info.basic', 'video.publish', 'video.upload'];
const API = 'https://open.tiktokapis.com/v2';
const key = () => process.env.TIKTOK_CLIENT_KEY ?? '';
const secret = () => process.env.TIKTOK_CLIENT_SECRET ?? '';
export const MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
const splitScopes = (s: unknown) => String(s ?? '').split(/[ ,]+/).filter(Boolean);
export const appAudited = () => process.env.TIKTOK_APP_AUDITED === 'true';
const PRIVACY: Record<string, string> = { public: 'PUBLIC_TO_EVERYONE', friends: 'MUTUAL_FOLLOW_FRIENDS', followers: 'FOLLOWER_OF_CREATOR', private: 'SELF_ONLY' };

/** TikTok business errors arrive as HTTP 200 + { error: { code, message } }. Map them onto the failure classes. */
export function failFromBody(body: any): void {
  const code = body?.error?.code;
  if (!code || code === 'ok') return;
  const message = String(body.error.message ?? code);
  const status = /access_token_invalid|token_expired|invalid_token/.test(code) ? 401 : /scope_not_authorized|scope_permission|user_banned|not_authorized/.test(code) ? 403 : /rate_limit|too_many|spam_risk/.test(code) ? 429 : 400;
  throw new ProviderHttpError({ status, message, reason: String(code) }, `TikTok error ${code}`);
}
const call = async <T = any>(path: string, o: Parameters<typeof providerCall>[1]): Promise<T> => { const r = await providerCall<T>(`${API}${path}`, o); failFromBody(r.body); return r.body; };

export const tiktokOAuth: OAuthAdapter = {
  family: 'tiktok',
  usesPkce: true,
  scopes: TIKTOK_SCOPES,
  buildAuthUrl({ state, redirectUri, codeChallenge }) {
    const u = new URL('https://www.tiktok.com/v2/auth/authorize/');
    u.searchParams.set('client_key', key()); u.searchParams.set('scope', TIKTOK_SCOPES.join(',')); u.searchParams.set('response_type', 'code');
    u.searchParams.set('redirect_uri', redirectUri); u.searchParams.set('state', state);
    if (codeChallenge) { u.searchParams.set('code_challenge', codeChallenge); u.searchParams.set('code_challenge_method', 'S256'); }
    return u.toString();
  },
  async exchangeCode({ code, redirectUri, codeVerifier }): Promise<TokenSet> {
    const r = await providerCall<{ access_token: string; expires_in?: number; refresh_token?: string; scope?: string }>(`${API}/oauth/token/`, { method: 'POST', form: { client_key: key(), client_secret: secret(), code, grant_type: 'authorization_code', redirect_uri: redirectUri, code_verifier: codeVerifier }, idempotent: true });
    return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token ?? null, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null, scopes: splitScopes(r.body.scope) };
  },
  async discoverAccounts(tokens): Promise<DiscoveredAccount[]> {
    const b = await call<{ data?: { user?: { open_id?: string; display_name?: string; avatar_url?: string } } }>('/user/info/', { token: tokens.accessToken, query: { fields: 'open_id,display_name,avatar_url' } });
    const u = b.data?.user; if (!u?.open_id) return [];
    return [{ provider: 'tiktok', providerAccountId: u.open_id, displayName: u.display_name || 'TikTok account', avatarUrl: u.avatar_url ?? null, accountType: 'professional_account', accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? null, tokenExpiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes, metadata: { audited: appAudited(), restriction: appAudited() ? null : 'Posts are private until the TikTok app passes TikTok\'s audit.' } }];
  },
  async refreshToken(_a, refreshToken) {
    if (!refreshToken) throw new Error('no refresh token');
    const r = await providerCall<{ access_token: string; refresh_token?: string; expires_in?: number }>(`${API}/oauth/token/`, { method: 'POST', form: { client_key: key(), client_secret: secret(), grant_type: 'refresh_token', refresh_token: refreshToken }, idempotent: true });
    return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token ?? null, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null };
  },
};

const statusOf = async (token: string, publishId: string) => call<{ data?: { status?: string; fail_reason?: string; publicaly_available_post_id?: Array<string | number> } }>('/post/publish/status/fetch/', { method: 'POST', token, json: { publish_id: publishId }, idempotent: true });

export const tiktokAdapter: SocialProviderAdapter = {
  provider: 'tiktok',
  implemented: ['publish_video'],
  capabilitiesForScopes: (scopes): ProviderCapability[] => (scopes.includes('video.publish') ? ['publish_video'] : []),
  async publish(ctx, input) {
    const media = input.media[0];
    if (!media || media.kind !== 'video') throw new ProviderHttpError({ status: 400, message: 'TikTok needs one video file.' });
    // 1) What may this creator do? Visibility is limited to their options AND to private until the app is audited.
    const creator = await call<{ data?: { privacy_level_options?: string[] } }>('/post/publish/creator_info/query/', { method: 'POST', token: ctx.accessToken, json: {}, idempotent: true });
    const allowed = creator.data?.privacy_level_options ?? ['SELF_ONLY'];
    const wanted = appAudited() ? (PRIVACY[String(input.options?.privacy)] ?? 'SELF_ONLY') : 'SELF_ONLY';
    if (!allowed.includes(wanted)) throw new ProviderHttpError({ status: 400, message: 'TikTok does not allow that visibility for this account.' });
    // 2) Open the file as a stream; the size is required up front.
    const src = await providerStream(media.url);
    if (!src.length) throw new ProviderHttpError({ status: 400, message: 'The video size could not be determined.' });
    if (src.length > MAX_SINGLE_CHUNK) throw new ProviderHttpError({ status: 400, message: 'TikTok videos over 64 MB are not supported yet.' });
    // 3) Initialise, then upload in one chunk.
    const init = await call<{ data?: { publish_id?: string; upload_url?: string } }>('/post/publish/video/init/', {
      method: 'POST', token: ctx.accessToken, idempotent: false,
      json: { post_info: { title: input.caption.slice(0, 2200), privacy_level: wanted, disable_duet: false, disable_comment: false, disable_stitch: false }, source_info: { source: 'FILE_UPLOAD', video_size: src.length, chunk_size: src.length, total_chunk_count: 1 } },
    });
    const publishId = init.data?.publish_id; const uploadUrl = init.data?.upload_url;
    if (!publishId || !uploadUrl) throw new ProviderHttpError({ status: 502, message: 'TikTok did not open an upload.', idempotentCall: false });
    await input.onRequestRef?.(publishId);
    await providerCall(uploadUrl, { method: 'PUT', rawBody: src.body, idempotent: false, timeoutMs: 15 * 60_000, headers: { 'Content-Type': media.mimeType, 'Content-Length': String(src.length), 'Content-Range': `bytes 0-${src.length - 1}/${src.length}` } });
    // 4) Brief bounded poll: surface an immediate rejection; otherwise report the publish id.
    for (let i = 0; i < 4; i++) {
      const s = (await statusOf(ctx.accessToken, publishId)).data;
      if (s?.status === 'FAILED') throw new ProviderHttpError({ status: 400, message: `TikTok rejected the video${s.fail_reason ? `: ${s.fail_reason}` : ''}.` });
      if (s?.status === 'PUBLISH_COMPLETE') { const vid = s.publicaly_available_post_id?.[0]; return { providerPostId: vid ? String(vid) : publishId, providerPostUrl: null }; }
      await new Promise((r) => setTimeout(r, process.env.NODE_ENV === 'test' ? 0 : 2_500));
    }
    return { providerPostId: publishId, providerPostUrl: null };
  },
  async checkPublishStatus(ctx, ref): Promise<PublishStatusCheck> {
    if (!ref) return { state: 'unknown' };
    const s = (await statusOf(ctx.accessToken, ref)).data;
    if (s?.status === 'PUBLISH_COMPLETE') return { state: 'published', providerPostId: String(s.publicaly_available_post_id?.[0] ?? ref) };
    if (s?.status === 'FAILED') return { state: 'not_published' };
    return { state: 'pending' };
  },
};
