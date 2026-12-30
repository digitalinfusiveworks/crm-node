/**
 * LinkedIn — organisation page publishing (text). Built to the Community Management API as documented; NOT verified against the
 * live service, and off unless MARKETING_PROVIDER_LINKEDIN=true with LINKEDIN_CLIENT_ID/SECRET set. Needs LinkedIn's
 * Community Management API product access, which is reviewed by LinkedIn.
 * Not implemented (and not offered): images/video (they need a separate upload handshake), comments, insights.
 */
import { ProviderCapability } from '../../../config/marketing';
import { providerCall } from './http';
import { DiscoveredAccount, OAuthAdapter, ProviderHttpError, SocialProviderAdapter, TokenSet } from './types';

export const LINKEDIN_SCOPES = ['w_organization_social', 'r_organization_social', 'rw_organization_admin'];
const clientId = () => process.env.LINKEDIN_CLIENT_ID ?? '';
const clientSecret = () => process.env.LINKEDIN_CLIENT_SECRET ?? '';
/** LinkedIn retires API versions (YYYYMM) about a year after release; kept in one overridable place. */
const version = () => process.env.LINKEDIN_API_VERSION || '202405';
const rest = () => ({ 'LinkedIn-Version': version(), 'X-Restli-Protocol-Version': '2.0.0' });
const splitScopes = (s: unknown) => String(s ?? '').split(/[ ,]+/).filter(Boolean);

/** LinkedIn "little text" reserves these characters; unescaped they are parsed as markup and the post is rejected or mangled. */
export const escapeCommentary = (t: string): string => t.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);

export const linkedinOAuth: OAuthAdapter = {
  family: 'linkedin',
  scopes: LINKEDIN_SCOPES,
  buildAuthUrl({ state, redirectUri }) {
    const u = new URL('https://www.linkedin.com/oauth/v2/authorization');
    u.searchParams.set('response_type', 'code'); u.searchParams.set('client_id', clientId()); u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state); u.searchParams.set('scope', LINKEDIN_SCOPES.join(' '));
    return u.toString();
  },
  async exchangeCode({ code, redirectUri }): Promise<TokenSet> {
    const r = await providerCall<{ access_token: string; expires_in?: number; refresh_token?: string; scope?: string }>('https://www.linkedin.com/oauth/v2/accessToken', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId(), client_secret: clientSecret() }, idempotent: true });
    return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token ?? null, expiresAt: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000) : null, scopes: splitScopes(r.body.scope) };
  },
  async discoverAccounts(tokens): Promise<DiscoveredAccount[]> {
    const acl = await providerCall<{ elements?: Array<{ organization?: string }> }>('https://api.linkedin.com/rest/organizationAcls', { token: tokens.accessToken, headers: rest(), query: { q: 'roleAssignee', role: 'ADMINISTRATOR', state: 'APPROVED' } });
    const ids = [...new Set((acl.body.elements ?? []).map((e) => /urn:li:organization:(\d+)/.exec(e.organization ?? '')?.[1]).filter(Boolean) as string[])].slice(0, 20);
    const out: DiscoveredAccount[] = [];
    for (const id of ids) {
      const org = await providerCall<{ localizedName?: string; vanityName?: string }>(`https://api.linkedin.com/rest/organizations/${id}`, { token: tokens.accessToken, headers: rest() }).catch(() => null);
      out.push({ provider: 'linkedin', providerAccountId: id, displayName: org?.body.localizedName ?? `Organisation ${id}`, username: org?.body.vanityName ?? null, accountType: 'organization', accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? null, tokenExpiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes, metadata: { urn: `urn:li:organization:${id}` } });
    }
    return out;
  },
};

export const linkedinAdapter: SocialProviderAdapter = {
  provider: 'linkedin',
  implemented: ['publish_text'],
  capabilitiesForScopes: (scopes): ProviderCapability[] => (scopes.includes('w_organization_social') ? ['publish_text'] : []),
  async publish(ctx, input) {
    if (input.media.length) throw new ProviderHttpError({ status: 400, message: 'LinkedIn posts with images or video are not supported yet.' });
    const author = `urn:li:organization:${ctx.connection.providerAccountId}`;
    const r = await providerCall('https://api.linkedin.com/rest/posts', {
      method: 'POST', token: ctx.accessToken, headers: rest(), idempotent: false,
      json: { author, commentary: escapeCommentary(input.caption), visibility: 'PUBLIC', distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false },
    });
    const urn = r.headers.get('x-restli-id') || r.headers.get('x-linkedin-id') || `linkedin:${input.idempotencyKey}`;
    return { providerPostId: urn, providerPostUrl: urn.startsWith('urn:') ? `https://www.linkedin.com/feed/update/${urn}` : null };
  },
};
