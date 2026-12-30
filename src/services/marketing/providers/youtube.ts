/**
 * YouTube — channel discovery and video upload (resumable, streamed). Built to the YouTube Data API v3 as documented; NOT verified
 * live; off unless MARKETING_PROVIDER_YOUTUBE=true with GOOGLE_CLIENT_ID/SECRET set. The OAuth consent screen needs Google's
 * verification, and videos.insert costs 1,600 quota units (10,000/day by default): quota exhaustion is reported as a limit and retried
 * later, never as "missing permission". Uploads default to PRIVATE. No publish-status polling: an unconfirmed upload is a human decision.
 */
import { ProviderCapability } from '../../../config/marketing';
import { googleAuthUrl, googleExchange, googleRefresh } from './google';
import { providerCall, providerStream } from './http';
import { DiscoveredAccount, OAuthAdapter, ProviderHttpError, SocialProviderAdapter } from './types';

export const YOUTUBE_SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];
const UPLOAD_SCOPE = YOUTUBE_SCOPES[0];

export const youtubeOAuth: OAuthAdapter = {
  family: 'youtube',
  scopes: YOUTUBE_SCOPES,
  buildAuthUrl: ({ state, redirectUri }) => googleAuthUrl({ state, redirectUri, scopes: YOUTUBE_SCOPES }),
  exchangeCode: ({ code, redirectUri }) => googleExchange(code, redirectUri),
  async discoverAccounts(tokens): Promise<DiscoveredAccount[]> {
    const r = await providerCall<{ items?: Array<{ id: string; snippet?: { title?: string; customUrl?: string; thumbnails?: { default?: { url?: string } } } }> }>('https://www.googleapis.com/youtube/v3/channels', { token: tokens.accessToken, query: { part: 'snippet', mine: 'true' } });
    return (r.body.items ?? []).slice(0, 20).map((c) => ({ provider: 'youtube' as const, providerAccountId: c.id, displayName: c.snippet?.title || 'YouTube channel', username: c.snippet?.customUrl ?? null, avatarUrl: c.snippet?.thumbnails?.default?.url ?? null, accountType: 'channel' as const, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? null, tokenExpiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes, metadata: {} }));
  },
  refreshToken: (_a, refreshToken) => googleRefresh(refreshToken),
};

export const youtubeAdapter: SocialProviderAdapter = {
  provider: 'youtube',
  implemented: ['publish_video'],
  capabilitiesForScopes: (scopes): ProviderCapability[] => (scopes.includes(UPLOAD_SCOPE) ? ['publish_video'] : []),
  async publish(ctx, input) {
    const media = input.media[0];
    if (!media || media.kind !== 'video') throw new ProviderHttpError({ status: 400, message: 'YouTube needs one video file.' });
    const src = await providerStream(media.url);
    const title = String(input.options?.title ?? input.caption.split('\n')[0] ?? '').trim().slice(0, 100) || 'Untitled video';
    const privacy = ['public', 'unlisted', 'private'].includes(input.options?.privacy) ? input.options.privacy : 'private';
    // 1) Start a resumable session.
    const init = await providerCall('https://www.googleapis.com/upload/youtube/v3/videos', {
      method: 'POST', token: ctx.accessToken, idempotent: false, query: { uploadType: 'resumable', part: 'snippet,status' },
      headers: { 'X-Upload-Content-Type': media.mimeType, ...(src.length ? { 'X-Upload-Content-Length': String(src.length) } : {}) },
      json: { snippet: { title, description: input.caption.slice(0, 5000), categoryId: '22' }, status: { privacyStatus: privacy, selfDeclaredMadeForKids: false } },
    });
    const session = init.headers.get('location');
    if (!session) throw new ProviderHttpError({ status: 502, message: 'YouTube did not open an upload session.', idempotentCall: false });
    await input.onRequestRef?.(session); // recorded so a crash mid-upload is reconciled by a person, never blindly repeated
    // 2) Stream the file to the session (the session URL is the credential for this step).
    const done = await providerCall<{ id?: string }>(session, { method: 'PUT', rawBody: src.body, idempotent: false, timeoutMs: 30 * 60_000, headers: { 'Content-Type': media.mimeType, ...(src.length ? { 'Content-Length': String(src.length) } : {}) } });
    const id = done.body?.id;
    if (!id) throw new ProviderHttpError({ status: 502, message: 'YouTube did not confirm the upload.', idempotentCall: false });
    return { providerPostId: id, providerPostUrl: `https://www.youtube.com/watch?v=${id}` };
  },
};
