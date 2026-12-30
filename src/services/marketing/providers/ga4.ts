/**
 * Google Analytics 4 — website sessions, users and key events for attribution (read-only). Built to the Admin and Data APIs as
 * documented; NOT verified live; off unless MARKETING_PROVIDER_GOOGLE_ANALYTICS=true with GOOGLE_CLIENT_ID/SECRET set.
 * One connection per GA4 property the person can read. Google renamed "conversions" to "key events"; we ask for keyEvents and fall
 * back to conversions for older properties, and report any metric the property refuses instead of inventing it.
 */
import { ProviderCapability } from '../../../config/marketing';
import { googleAuthUrl, googleExchange, googleRefresh } from './google';
import { providerCall } from './http';
import { DiscoveredAccount, OAuthAdapter, ProviderHttpError, SocialProviderAdapter } from './types';

export const GA4_SCOPES = ['https://www.googleapis.com/auth/analytics.readonly'];

export const ga4OAuth: OAuthAdapter = {
  family: 'google_analytics',
  scopes: GA4_SCOPES,
  buildAuthUrl: ({ state, redirectUri }) => googleAuthUrl({ state, redirectUri, scopes: GA4_SCOPES }),
  exchangeCode: ({ code, redirectUri }) => googleExchange(code, redirectUri),
  async discoverAccounts(tokens): Promise<DiscoveredAccount[]> {
    const r = await providerCall<{ accountSummaries?: Array<{ displayName?: string; propertySummaries?: Array<{ property?: string; displayName?: string }> }> }>('https://analyticsadmin.googleapis.com/v1beta/accountSummaries', { token: tokens.accessToken, query: { pageSize: 200 } });
    const out: DiscoveredAccount[] = [];
    for (const a of r.body.accountSummaries ?? []) for (const p of a.propertySummaries ?? []) {
      const id = /^properties\/(\d+)$/.exec(p.property ?? '')?.[1]; if (!id || out.length >= 50) continue;
      out.push({ provider: 'google_analytics', providerAccountId: id, displayName: `${p.displayName ?? `Property ${id}`}${a.displayName ? ` (${a.displayName})` : ''}`, accountType: 'property', accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? null, tokenExpiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes, metadata: {} });
    }
    return out;
  },
  refreshToken: (_a, refreshToken) => googleRefresh(refreshToken),
};

const ymd = (v: string) => `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
const iso = (d: Date) => d.toISOString().slice(0, 10);

export const ga4Adapter: SocialProviderAdapter = {
  provider: 'google_analytics',
  implemented: ['read_insights'],
  capabilitiesForScopes: (scopes): ProviderCapability[] => (scopes.includes(GA4_SCOPES[0]) ? ['read_insights'] : []),
  async syncInsights(ctx, range) {
    const url = `https://analyticsdata.googleapis.com/v1beta/properties/${ctx.connection.providerAccountId}:runReport`;
    const run = (metrics: string[]) => providerCall<{ rows?: Array<{ dimensionValues: Array<{ value: string }>; metricValues: Array<{ value: string }> }> }>(url, { method: 'POST', token: ctx.accessToken, idempotent: true, json: { dateRanges: [{ startDate: iso(range.from), endDate: iso(range.to) }], dimensions: [{ name: 'date' }], metrics: metrics.map((name) => ({ name })), limit: 400 } });
    let metrics = ['sessions', 'totalUsers', 'keyEvents']; const unavailable: string[] = [];
    let res;
    try { res = await run(metrics); }
    catch (e) {
      if (!(e instanceof ProviderHttpError) || e.failure.status !== 400) throw e;
      unavailable.push('keyEvents'); metrics = ['sessions', 'totalUsers', 'conversions']; // older property: key events were called conversions
      try { res = await run(metrics); } catch (e2) { if (!(e2 instanceof ProviderHttpError) || e2.failure.status !== 400) throw e2; unavailable.push('conversions'); metrics = ['sessions', 'totalUsers']; res = await run(metrics); }
    }
    const rows = (res.body.rows ?? []).flatMap((r) => r.metricValues.map((m, i) => ({ field: metrics[i], value: Number(m.value), date: ymd(r.dimensionValues[0].value) })));
    return { rows, unavailable: unavailable.length === 2 ? unavailable : unavailable.filter((u) => !metrics.includes(u)), apiVersion: 'v1beta' };
  },
};
