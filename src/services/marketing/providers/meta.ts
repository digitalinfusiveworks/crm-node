import { ProviderCapability } from '../../../config/marketing';
import { RawInsight } from '../metrics';
import { providerCall } from './http';
import {
  AdapterContext, DiscoveredAccount, OAuthAdapter, ProviderPendingError, PublishInput, PublishResult, PublishStatusCheck, SocialProviderAdapter, TokenSet,
} from './types';

/**
 * Meta (Facebook Pages + Instagram professional accounts).
 *
 * Coded against Meta's published Graph API documentation. It has NOT been run
 * against live Meta servers from this repository (that needs an approved app); it
 * is covered by contract tests with canned responses (tests/marketingProviders.test.ts).
 * Verify each flow in Meta's sandbox / with test users before enabling it for customers.
 *
 * Tokens are always sent in the Authorization header, never in a URL.
 */
export const graphVersion = (): string => process.env.META_GRAPH_API_VERSION || 'v21.0';
const GRAPH = () => `https://graph.facebook.com/${graphVersion()}`;

// Minimal scopes for the Phase-1 features. Every addition needs Meta App Review — keep this list honest.
export const META_SCOPES = [
  'pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'pages_manage_engagement', 'pages_messaging',
  'instagram_basic', 'instagram_content_publish', 'instagram_manage_comments', 'instagram_manage_messages',
  'instagram_manage_insights', 'read_insights', 'business_management',
];

/** Granted scope → what it unlocks. A capability is only offered when its scope was actually granted. */
const FB_SCOPE_CAPS: Record<string, ProviderCapability[]> = {
  pages_manage_posts: ['publish_text', 'publish_image', 'publish_video'],
  pages_read_engagement: ['read_comments'],
  pages_manage_engagement: ['reply_to_comment', 'moderate_comments'],
  pages_messaging: ['read_conversations', 'send_reply'],
  read_insights: ['read_insights'],
};
const IG_SCOPE_CAPS: Record<string, ProviderCapability[]> = {
  instagram_content_publish: ['publish_image', 'publish_video', 'publish_carousel'],
  instagram_manage_comments: ['read_comments', 'reply_to_comment', 'moderate_comments'],
  instagram_manage_messages: ['read_conversations', 'send_reply'],
  instagram_manage_insights: ['read_insights'],
};
const capsFrom = (map: Record<string, ProviderCapability[]>, scopes: string[]) => [...new Set(scopes.flatMap((s) => map[s] ?? []))];

const appId = () => process.env.META_APP_ID || '';
const appSecret = () => process.env.META_APP_SECRET || '';

// ── OAuth ───────────────────────────────────────────────────────────────────
export const metaOAuth: OAuthAdapter = {
  family: 'meta',
  scopes: META_SCOPES,
  buildAuthUrl({ state, redirectUri }) {
    const u = new URL(`https://www.facebook.com/${graphVersion()}/dialog/oauth`);
    u.searchParams.set('client_id', appId());
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('response_type', 'code');
    // Facebook Login for Business apps authorise through a Configuration (config_id) instead of a scope list.
    // Set META_LOGIN_CONFIG_ID to use it; leave it unset for classic Facebook Login (scope list).
    const configId = process.env.META_LOGIN_CONFIG_ID?.trim();
    if (configId) {
      u.searchParams.set('config_id', configId);
      u.searchParams.set('override_default_response_type', 'true');
    } else {
      u.searchParams.set('scope', META_SCOPES.join(','));
    }
    return u.toString();
  },
  async exchangeCode({ code, redirectUri }): Promise<TokenSet> {
    const short = await providerCall<{ access_token: string }>(`${GRAPH()}/oauth/access_token`, { method: 'POST', form: { client_id: appId(), client_secret: appSecret(), redirect_uri: redirectUri, code }, idempotent: true });
    const long = await providerCall<{ access_token: string; expires_in?: number }>(`${GRAPH()}/oauth/access_token`, { method: 'POST', form: { grant_type: 'fb_exchange_token', client_id: appId(), client_secret: appSecret(), fb_exchange_token: short.body.access_token }, idempotent: true });
    const perms = await providerCall<{ data: Array<{ permission: string; status: string }> }>(`${GRAPH()}/me/permissions`, { token: long.body.access_token });
    const scopes = (perms.body.data ?? []).filter((p) => p.status === 'granted').map((p) => p.permission);
    return { accessToken: long.body.access_token, expiresAt: long.body.expires_in ? new Date(Date.now() + long.body.expires_in * 1000) : null, scopes };
  },
  async refreshToken(accessToken: string) {
    // Long-lived user tokens can be exchanged for a fresh long-lived token before they lapse.
    const r = await providerCall<{ access_token: string; expires_in?: number }>(`${GRAPH()}/oauth/access_token`, { method: 'POST', form: { grant_type: 'fb_exchange_token', client_id: appId(), client_secret: appSecret(), fb_exchange_token: accessToken }, idempotent: true });
    return { accessToken: r.body.access_token, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null };
  },
  async discoverAccounts(tokens): Promise<DiscoveredAccount[]> {
    const fields = 'id,name,picture{url},access_token,instagram_business_account{id,username,name,profile_picture_url}';
    const out: DiscoveredAccount[] = [];
    let url: string | null = `${GRAPH()}/me/accounts`;
    let query: Record<string, string | number> | undefined = { fields, limit: 100 };
    for (let page = 0; url && page < 5; page++) {
      const res: { body: any } = await providerCall<any>(url, { token: tokens.accessToken, query });
      for (const p of res.body.data ?? []) {
        if (!p.access_token) continue; // no manage rights on this page
        const pageIndex = out.length;
        // A Page token derived from a long-lived user token does not expire.
        out.push({ provider: 'facebook', providerAccountId: String(p.id), displayName: p.name, avatarUrl: p.picture?.data?.url ?? null, accountType: 'page', accessToken: p.access_token, tokenExpiresAt: null, scopes: tokens.scopes, metadata: { pageId: String(p.id) } });
        const ig = p.instagram_business_account;
        if (ig?.id) {
          out.push({ provider: 'instagram', providerAccountId: String(ig.id), displayName: ig.name || ig.username || 'Instagram', username: ig.username ?? null, avatarUrl: ig.profile_picture_url ?? null, accountType: 'professional_account', accessToken: p.access_token, tokenExpiresAt: null, scopes: tokens.scopes, parentIndex: pageIndex, metadata: { igUserId: String(ig.id), pageId: String(p.id) } });
        }
      }
      url = res.body.paging?.next ?? null;
      query = undefined; // `next` already carries its own query
    }
    return out;
  },
  async subscribeWebhooks(account) {
    if (account.provider !== 'facebook') return true; // Instagram is subscribed through its Page + the app-level subscription
    try {
      await providerCall(`${GRAPH()}/${account.providerAccountId}/subscribed_apps`, { method: 'POST', token: account.accessToken, form: { subscribed_fields: 'feed,messages' }, idempotent: true });
      return true;
    } catch { return false; }
  },
  async revoke(accessToken) {
    await providerCall(`${GRAPH()}/me/permissions`, { method: 'DELETE', token: accessToken, idempotent: true });
  },
};

// ── Shared helpers ──────────────────────────────────────────────────────────
const tokenOf = (ctx: AdapterContext) => ctx.accessToken;
const pageIdOf = (ctx: AdapterContext) => String(ctx.connection.metadata.pageId ?? ctx.connection.providerAccountId);

async function sinceUntil(from: Date, to: Date) {
  return { since: Math.floor(from.getTime() / 1000), until: Math.floor(to.getTime() / 1000) };
}

// ── Facebook ────────────────────────────────────────────────────────────────
async function publishFacebook(ctx: AdapterContext, input: PublishInput): Promise<PublishResult> {
  const page = pageIdOf(ctx);
  const t = tokenOf(ctx);
  const images = input.media.filter((m) => m.kind === 'image');
  const video = input.media.find((m) => m.kind === 'video');
  let id: string;
  if (video) {
    const r = await providerCall<{ id: string }>(`${GRAPH()}/${page}/videos`, { method: 'POST', token: t, form: { file_url: video.url, description: input.caption }, idempotent: false });
    id = r.body.id;
  } else if (images.length === 1) {
    const r = await providerCall<{ id: string; post_id?: string }>(`${GRAPH()}/${page}/photos`, { method: 'POST', token: t, form: { url: images[0].url, caption: input.caption, published: 'true' }, idempotent: false });
    id = r.body.post_id || r.body.id;
  } else if (images.length > 1) {
    // Upload unpublished, then attach all to one feed post. If the final call fails the photos are orphaned but invisible.
    const ids: string[] = [];
    for (const img of images) {
      const r = await providerCall<{ id: string }>(`${GRAPH()}/${page}/photos`, { method: 'POST', token: t, form: { url: img.url, published: 'false' }, idempotent: false });
      ids.push(r.body.id);
    }
    const form: Record<string, string> = { message: input.caption };
    ids.forEach((pid, i) => { form[`attached_media[${i}]`] = JSON.stringify({ media_fbid: pid }); });
    const r = await providerCall<{ id: string }>(`${GRAPH()}/${page}/feed`, { method: 'POST', token: t, form, idempotent: false });
    id = r.body.id;
  } else {
    const r = await providerCall<{ id: string }>(`${GRAPH()}/${page}/feed`, { method: 'POST', token: t, form: { message: input.caption }, idempotent: false });
    id = r.body.id;
  }
  return { providerPostId: id, providerPostUrl: `https://www.facebook.com/${id}` };
}

// ── Instagram ───────────────────────────────────────────────────────────────
/** Mutable only so tests can avoid real sleeps. */
export const igPoll = { attempts: 6, ms: 5000 };

async function igContainerStatus(ctx: AdapterContext, creationId: string): Promise<string> {
  const r = await providerCall<{ status_code?: string }>(`${GRAPH()}/${creationId}`, { token: tokenOf(ctx), query: { fields: 'status_code' } });
  return r.body.status_code || 'UNKNOWN';
}

async function publishInstagram(ctx: AdapterContext, input: PublishInput): Promise<PublishResult> {
  const ig = String(ctx.connection.metadata.igUserId ?? ctx.connection.providerAccountId);
  const t = tokenOf(ctx);
  let creationId = input.resumeRef || null;

  if (!creationId) {
    const mk = async (form: Record<string, string>) => (await providerCall<{ id: string }>(`${GRAPH()}/${ig}/media`, { method: 'POST', token: t, form, idempotent: false })).body.id;
    if (input.media.length > 1 || input.contentType === 'carousel') {
      const children: string[] = [];
      for (const m of input.media) {
        children.push(await mk(m.kind === 'video'
          ? { media_type: 'VIDEO', video_url: m.url, is_carousel_item: 'true' }
          : { image_url: m.url, is_carousel_item: 'true' }));
      }
      creationId = await mk({ media_type: 'CAROUSEL', children: children.join(','), caption: input.caption });
    } else if (input.media[0]?.kind === 'video') {
      creationId = await mk({ media_type: 'REELS', video_url: input.media[0].url, caption: input.caption });
    } else {
      creationId = await mk({ image_url: input.media[0].url, caption: input.caption });
    }
    // Persist BEFORE publishing: if we crash between here and media_publish, a retry resumes this container instead of making a second one.
    await input.onRequestRef?.(creationId);
  }

  // Containers (especially video) need processing time before they can be published.
  let status = await igContainerStatus(ctx, creationId);
  for (let i = 0; i < igPoll.attempts && status === 'IN_PROGRESS'; i++) {
    await new Promise((r) => setTimeout(r, igPoll.ms));
    status = await igContainerStatus(ctx, creationId);
  }
  if (status === 'IN_PROGRESS') throw new ProviderPendingError(creationId, 60);
  if (status === 'ERROR' || status === 'EXPIRED') {
    const { ProviderHttpError } = await import('./types');
    throw new ProviderHttpError({ status: 400, code: 100, message: `Instagram could not process the media (${status})`, idempotentCall: true }, `Instagram container ${status}`);
  }
  if (status === 'PUBLISHED') return { providerPostId: creationId, providerPostUrl: null };

  const pub = await providerCall<{ id: string }>(`${GRAPH()}/${ig}/media_publish`, { method: 'POST', token: t, form: { creation_id: creationId }, idempotent: false });
  let permalink: string | null = null;
  try { permalink = (await providerCall<{ permalink?: string }>(`${GRAPH()}/${pub.body.id}`, { token: t, query: { fields: 'permalink' } })).body.permalink ?? null; } catch { /* the post is live; the link is a nicety */ }
  return { providerPostId: pub.body.id, providerPostUrl: permalink };
}

// ── Insights ────────────────────────────────────────────────────────────────
/** One request per metric: the platform retires metrics often, and one rejected metric must not lose the rest. */
async function pullInsights(ctx: AdapterContext, objectId: string, metrics: string[], range: { from: Date; to: Date }, extra: Record<string, string> = {}) {
  const rows: RawInsight[] = [];
  const unavailable: string[] = [];
  const { since, until } = await sinceUntil(range.from, range.to);
  for (const metric of metrics) {
    try {
      const r = await providerCall<{ data: Array<{ name: string; values: Array<{ value: number | Record<string, number>; end_time?: string }> }> }>(`${GRAPH()}/${objectId}/insights`, { token: tokenOf(ctx), query: { metric, period: 'day', since, until, ...extra } });
      for (const series of r.body.data ?? []) for (const v of series.values ?? []) {
        if (typeof v.value === 'number' && v.end_time) rows.push({ field: series.name, value: v.value, date: v.end_time.slice(0, 10) });
      }
    } catch { unavailable.push(metric); }
  }
  return { rows, unavailable, apiVersion: graphVersion() };
}

export const facebookAdapter: SocialProviderAdapter = {
  provider: 'facebook',
  implemented: ['publish_text', 'publish_image', 'publish_video', 'reply_to_comment', 'moderate_comments', 'send_reply', 'read_insights', 'read_comments', 'read_conversations'],
  capabilitiesForScopes: (scopes) => capsFrom(FB_SCOPE_CAPS, scopes),
  publish: publishFacebook,
  async checkPublishStatus() { return { state: 'unknown' } as PublishStatusCheck; }, // a Page post has no pre-publish handle to look up
  async replyToComment(ctx, { commentId, text }) {
    const r = await providerCall<{ id?: string }>(`${GRAPH()}/${commentId}/comments`, { method: 'POST', token: tokenOf(ctx), form: { message: text }, idempotent: false });
    return { providerReplyId: r.body.id ?? null };
  },
  async hideComment(ctx, { commentId, hidden }) {
    await providerCall(`${GRAPH()}/${commentId}`, { method: 'POST', token: tokenOf(ctx), form: { is_hidden: String(hidden) }, idempotent: true });
  },
  async sendMessage(ctx, { recipientId, text }) {
    const r = await providerCall<{ message_id?: string }>(`${GRAPH()}/${pageIdOf(ctx)}/messages`, { method: 'POST', token: tokenOf(ctx), json: { recipient: { id: recipientId }, messaging_type: 'RESPONSE', message: { text } }, idempotent: false });
    return { providerMessageId: r.body.message_id ?? null };
  },
  syncInsights: (ctx, range) => pullInsights(ctx, pageIdOf(ctx), ['page_impressions_unique', 'page_post_engagements', 'page_video_views'], range),
};

export const instagramAdapter: SocialProviderAdapter = {
  provider: 'instagram',
  implemented: ['publish_image', 'publish_video', 'publish_carousel', 'reply_to_comment', 'moderate_comments', 'send_reply', 'read_insights', 'read_comments', 'read_conversations'],
  capabilitiesForScopes: (scopes) => capsFrom(IG_SCOPE_CAPS, scopes),
  publish: publishInstagram,
  async checkPublishStatus(ctx, ref): Promise<PublishStatusCheck> {
    if (!ref) return { state: 'unknown' };
    const status = await igContainerStatus(ctx, ref);
    if (status === 'PUBLISHED') return { state: 'published', providerPostId: ref };
    if (status === 'FINISHED') return { state: 'not_published' };
    if (status === 'IN_PROGRESS') return { state: 'pending' };
    return { state: 'unknown' };
  },
  async replyToComment(ctx, { commentId, text }) {
    const r = await providerCall<{ id?: string }>(`${GRAPH()}/${commentId}/replies`, { method: 'POST', token: tokenOf(ctx), form: { message: text }, idempotent: false });
    return { providerReplyId: r.body.id ?? null };
  },
  async hideComment(ctx, { commentId, hidden }) {
    await providerCall(`${GRAPH()}/${commentId}`, { method: 'POST', token: tokenOf(ctx), form: { hide: String(hidden) }, idempotent: true });
  },
  async sendMessage(ctx, { recipientId, text }) {
    const r = await providerCall<{ message_id?: string }>(`${GRAPH()}/${pageIdOf(ctx)}/messages`, { method: 'POST', token: tokenOf(ctx), json: { recipient: { id: recipientId }, messaging_type: 'RESPONSE', message: { text } }, idempotent: false });
    return { providerMessageId: r.body.message_id ?? null };
  },
  syncInsights: (ctx, range) => pullInsights(ctx, String(ctx.connection.metadata.igUserId ?? ctx.connection.providerAccountId), ['reach', 'follower_count'], range),
};
