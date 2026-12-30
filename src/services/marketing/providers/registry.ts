import { CAPABILITIES, OAuthFamily, PROVIDER_CEILING, PROVIDER_LABEL, Provider, ProviderCapability, familyEnabled, providerEnabled } from '../../../config/marketing';
import { facebookAdapter, instagramAdapter, metaOAuth } from './meta';
import { PENDING_PROVIDERS, PROVIDER_INFO } from './pending';
import { ga4Adapter, ga4OAuth } from './ga4';
import { linkedinAdapter, linkedinOAuth } from './linkedin';
import { tiktokAdapter, tiktokOAuth } from './tiktok';
import { xAdapter, xOAuth } from './x';
import { youtubeAdapter, youtubeOAuth } from './youtube';
import { sandboxAdapter, sandboxWhatsApp } from './sandbox';
import { OAuthAdapter, PendingProviderInfo, SocialProviderAdapter, WhatsAppAdapter } from './types';
import { whatsappAdapter, whatsappMessaging, whatsappOAuth } from './whatsapp';

const ADAPTERS: Partial<Record<Provider, SocialProviderAdapter>> = {
  facebook: facebookAdapter, instagram: instagramAdapter, whatsapp: whatsappAdapter, sandbox: sandboxAdapter,
  linkedin: linkedinAdapter, x: xAdapter, youtube: youtubeAdapter, tiktok: tiktokAdapter, google_analytics: ga4Adapter,
};
const OAUTH: Partial<Record<OAuthFamily, OAuthAdapter>> = { meta: metaOAuth, whatsapp: whatsappOAuth, linkedin: linkedinOAuth, x: xOAuth, youtube: youtubeOAuth, tiktok: tiktokOAuth, google_analytics: ga4OAuth };

export const getAdapter = (p: Provider): SocialProviderAdapter | null => ADAPTERS[p] ?? null;
export const getOAuthAdapter = (f: OAuthFamily): OAuthAdapter | null => OAUTH[f] ?? null;
export const getWhatsAppAdapter = (sandbox: boolean): WhatsAppAdapter => (sandbox ? sandboxWhatsApp : whatsappMessaging);
export const pendingInfo = (p: Provider): PendingProviderInfo | null => PENDING_PROVIDERS.find((x) => x.provider === p) ?? null;

/**
 * The capabilities a connection can actually exercise RIGHT NOW. Every layer only subtracts:
 *   provider ceiling  ∩  what the adapter has code for  ∩  what the granted scopes allow
 * and then nothing at all unless the connection is healthy, the provider is enabled
 * for this deployment, and it has not been paused for this workspace.
 */
export function effectiveCapabilities(c: { provider: Provider; scopes: string[]; status: string; sandbox?: boolean }, opts: { pausedProviders?: string[]; env?: NodeJS.ProcessEnv } = {}): ProviderCapability[] {
  if (c.status !== 'connected') return [];
  if (!providerEnabled(c.provider, opts.env)) return [];
  if (opts.pausedProviders?.includes(c.provider)) return [];
  const adapter = getAdapter(c.provider);
  if (!adapter) return [];
  const byScope = new Set(adapter.capabilitiesForScopes(c.scopes));
  const ceiling = new Set(PROVIDER_CEILING[c.provider]);
  const built = new Set(adapter.implemented);
  return CAPABILITIES.filter((cap) => ceiling.has(cap) && built.has(cap) && byScope.has(cap));
}

export interface DirectoryEntry { family: OAuthFamily | 'sandbox'; provider: Provider | null; label: string; available: boolean; reason: string | null; sandbox: boolean; implemented: ProviderCapability[]; prerequisites: string[] }

export function directory(env: NodeJS.ProcessEnv = process.env): DirectoryEntry[] {
  const entries: DirectoryEntry[] = [];
  const meta = familyEnabled('meta', env);
  entries.push({ family: 'meta', provider: null, label: 'Facebook Pages & Instagram', available: meta, sandbox: false, implemented: [...new Set([...facebookAdapter.implemented, ...instagramAdapter.implemented])], reason: meta ? null : 'Meta app credentials are not configured on this server.', prerequisites: ['Meta developer app (META_APP_ID / META_APP_SECRET)', 'App Review for the requested permissions', 'Instagram professional account linked to a Facebook Page'] });
  const wa = familyEnabled('whatsapp', env);
  entries.push({ family: 'whatsapp', provider: 'whatsapp', label: 'WhatsApp Business', available: wa, sandbox: false, implemented: whatsappAdapter.implemented, reason: wa ? null : 'Meta app credentials are not configured on this server.', prerequisites: ['WhatsApp Business Account and verified phone number', 'Approved message templates', 'Customer opt-in recorded for every recipient'] });
  for (const p of PROVIDER_INFO) {
    const family = p.provider as OAuthFamily; // for these five the family key is the provider key
    const on = familyEnabled(family, env);
    const flagOn = env[`MARKETING_PROVIDER_${p.provider.toUpperCase()}`] === 'true';
    const label = PROVIDER_LABEL[p.provider];
    entries.push({ family, provider: p.provider, label, available: on, sandbox: false, implemented: ADAPTERS[p.provider]?.implemented ?? [],
      reason: on ? null : !flagOn ? `Switched off on this server. Set MARKETING_PROVIDER_${p.provider.toUpperCase()}=true once ${label} has approved your app.` : 'The provider credentials are not configured on this server.',
      prerequisites: p.prerequisites });
  }
  if (providerEnabled('sandbox', env)) entries.push({ family: 'sandbox', provider: 'sandbox', label: 'Sandbox (no real posting)', available: true, sandbox: true, implemented: sandboxAdapter.implemented, reason: null, prerequisites: [] });
  return entries;
}
