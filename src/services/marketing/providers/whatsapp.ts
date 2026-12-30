import { ProviderCapability } from '../../../config/marketing';
import { providerCall } from './http';
import { graphVersion } from './meta';
import { AdapterContext, DiscoveredAccount, OAuthAdapter, SocialProviderAdapter, TokenSet, WhatsAppAdapter } from './types';

/**
 * WhatsApp Business Platform (Cloud API) — the official API only. No WhatsApp Web
 * automation, no unofficial libraries (handover §7.4).
 *
 * Like meta.ts: coded against the published docs, NOT yet run against live Meta
 * (needs an approved app, a WABA and a verified number). Contract-tested with canned
 * responses. Verify with Meta's test numbers before sending to real customers.
 */
const GRAPH = () => `https://graph.facebook.com/${graphVersion()}`;
const appId = () => process.env.META_APP_ID || '';
const appSecret = () => process.env.META_APP_SECRET || '';

export const WA_SCOPES = ['whatsapp_business_management', 'whatsapp_business_messaging', 'business_management'];
const WA_SCOPE_CAPS: Record<string, ProviderCapability[]> = {
  whatsapp_business_management: ['read_templates'],
  whatsapp_business_messaging: ['read_conversations', 'send_reply', 'send_template'],
};

export const whatsappOAuth: OAuthAdapter = {
  family: 'whatsapp',
  scopes: WA_SCOPES,
  buildAuthUrl({ state, redirectUri }) {
    const u = new URL(`https://www.facebook.com/${graphVersion()}/dialog/oauth`);
    u.searchParams.set('client_id', appId());
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', WA_SCOPES.join(','));
    return u.toString();
  },
  async exchangeCode({ code, redirectUri }): Promise<TokenSet> {
    const short = await providerCall<{ access_token: string }>(`${GRAPH()}/oauth/access_token`, { method: 'POST', form: { client_id: appId(), client_secret: appSecret(), redirect_uri: redirectUri, code }, idempotent: true });
    const long = await providerCall<{ access_token: string; expires_in?: number }>(`${GRAPH()}/oauth/access_token`, { method: 'POST', form: { grant_type: 'fb_exchange_token', client_id: appId(), client_secret: appSecret(), fb_exchange_token: short.body.access_token }, idempotent: true });
    const perms = await providerCall<{ data: Array<{ permission: string; status: string }> }>(`${GRAPH()}/me/permissions`, { token: long.body.access_token });
    return { accessToken: long.body.access_token, expiresAt: long.body.expires_in ? new Date(Date.now() + long.body.expires_in * 1000) : null, scopes: (perms.body.data ?? []).filter((p) => p.status === 'granted').map((p) => p.permission) };
  },
  async refreshToken(accessToken: string) {
    // Long-lived user tokens can be exchanged for a fresh long-lived token before they lapse.
    const r = await providerCall<{ access_token: string; expires_in?: number }>(`${GRAPH()}/oauth/access_token`, { method: 'POST', form: { grant_type: 'fb_exchange_token', client_id: appId(), client_secret: appSecret(), fb_exchange_token: accessToken }, idempotent: true });
    return { accessToken: r.body.access_token, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null };
  },
  async discoverAccounts(tokens): Promise<DiscoveredAccount[]> {
    // The WABAs the person shared with the app are listed in the token's granular scopes.
    const dbg = await providerCall<{ data: { granular_scopes?: Array<{ scope: string; target_ids?: string[] }> } }>(`${GRAPH()}/debug_token`, { token: `${appId()}|${appSecret()}`, query: { input_token: tokens.accessToken } });
    const wabaIds = [...new Set((dbg.body.data.granular_scopes ?? []).filter((g) => g.scope === 'whatsapp_business_management').flatMap((g) => g.target_ids ?? []))];
    const out: DiscoveredAccount[] = [];
    for (const waba of wabaIds) {
      const info = await providerCall<{ id: string; name?: string }>(`${GRAPH()}/${waba}`, { token: tokens.accessToken, query: { fields: 'id,name' } });
      const nums = await providerCall<{ data: Array<{ id: string; display_phone_number: string; verified_name?: string; quality_rating?: string }> }>(`${GRAPH()}/${waba}/phone_numbers`, { token: tokens.accessToken, query: { fields: 'id,display_phone_number,verified_name,quality_rating' } });
      for (const n of nums.body.data ?? []) {
        out.push({
          provider: 'whatsapp', providerAccountId: String(n.id), displayName: n.verified_name || n.display_phone_number, username: n.display_phone_number, accountType: 'phone_number',
          accessToken: tokens.accessToken, tokenExpiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes,
          metadata: { wabaId: String(waba), wabaName: info.body.name ?? null, phoneNumberId: String(n.id), displayPhoneNumber: n.display_phone_number, verifiedName: n.verified_name ?? null, qualityRating: n.quality_rating ?? null },
        });
      }
    }
    return out;
  },
  async subscribeWebhooks(account) {
    try {
      await providerCall(`${GRAPH()}/${account.metadata.wabaId}/subscribed_apps`, { method: 'POST', token: account.accessToken, idempotent: true });
      return true;
    } catch { return false; }
  },
  async revoke(accessToken) { await providerCall(`${GRAPH()}/me/permissions`, { method: 'DELETE', token: accessToken, idempotent: true }); },
};

const phoneId = (ctx: AdapterContext) => String(ctx.connection.metadata.phoneNumberId ?? ctx.connection.providerAccountId);

export const whatsappMessaging: WhatsAppAdapter = {
  async syncTemplates(ctx) {
    const out: Awaited<ReturnType<WhatsAppAdapter['syncTemplates']>> = [];
    let url: string | null = `${GRAPH()}/${ctx.connection.metadata.wabaId}/message_templates`;
    let query: Record<string, string | number> | undefined = { fields: 'id,name,language,category,status,components,quality_score,rejected_reason', limit: 100 };
    for (let page = 0; url && page < 20; page++) {
      const r: { body: any } = await providerCall<any>(url, { token: ctx.accessToken, query });
      for (const t of r.body.data ?? []) {
        out.push({ providerTemplateId: String(t.id), name: t.name, language: t.language, category: t.category, status: String(t.status || '').toUpperCase(), components: t.components ?? [], qualityScore: t.quality_score?.score ?? null, rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null });
      }
      url = r.body.paging?.next ?? null;
      query = undefined;
    }
    return out;
  },
  async sendTemplate(ctx, { to, name, language, bodyParams, headerParams }) {
    const components: any[] = [];
    if (headerParams?.length) components.push({ type: 'header', parameters: headerParams.map((text) => ({ type: 'text', text })) });
    if (bodyParams.length) components.push({ type: 'body', parameters: bodyParams.map((text) => ({ type: 'text', text })) });
    // Not idempotent on the provider side: the campaign sender claims each recipient with a lease and records the result.
    const r = await providerCall<{ messages?: Array<{ id: string }> }>(`${GRAPH()}/${phoneId(ctx)}/messages`, { method: 'POST', token: ctx.accessToken, idempotent: false, json: { messaging_product: 'whatsapp', to, type: 'template', template: { name, language: { code: language }, ...(components.length ? { components } : {}) } } });
    return { providerMessageId: String(r.body.messages?.[0]?.id ?? '') };
  },
  async sendText(ctx, { to, text }) {
    const r = await providerCall<{ messages?: Array<{ id: string }> }>(`${GRAPH()}/${phoneId(ctx)}/messages`, { method: 'POST', token: ctx.accessToken, idempotent: false, json: { messaging_product: 'whatsapp', to, type: 'text', text: { body: text, preview_url: false } } });
    return { providerMessageId: String(r.body.messages?.[0]?.id ?? '') };
  },
};

export const whatsappAdapter: SocialProviderAdapter = {
  provider: 'whatsapp',
  implemented: ['read_conversations', 'send_reply', 'read_templates', 'send_template'],
  capabilitiesForScopes: (scopes) => [...new Set(scopes.flatMap((s) => WA_SCOPE_CAPS[s] ?? []))],
  async sendMessage(ctx, { recipientId, text }) {
    const r = await whatsappMessaging.sendText(ctx, { to: recipientId, text });
    return { providerMessageId: r.providerMessageId || null };
  },
};
