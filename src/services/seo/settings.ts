import SeoSettings, { ISeoSettings } from '../../models/SeoSettings';

let cache: { at: number; value: ISeoSettings } | null = null;
const TTL = 15_000;

/** The module's single settings document (created on first read). Cached briefly; saving clears the cache. */
export async function getSettings(force = false): Promise<ISeoSettings> {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.value;
  const doc = await SeoSettings.findOneAndUpdate({ key: 'default' }, { $setOnInsert: { key: 'default' } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
  cache = { at: Date.now(), value: doc as ISeoSettings };
  return cache.value;
}
export function clearSettingsCache(): void { cache = null; }

const trimSlash = (u: string) => u.replace(/\/+$/, '');

/** The website origin pages are audited at: the setting, else SEO_AUDIT_BASE_URL / SITE_URL / PUBLIC_APP_URL. */
export function resolveBaseUrl(s: Pick<ISeoSettings, 'baseUrl'>): string | null {
  const raw = (s.baseUrl || process.env.SEO_AUDIT_BASE_URL || process.env.SITE_URL || process.env.PUBLIC_APP_URL || '').trim();
  if (!raw) return null;
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try { const u = new URL(withProto); return trimSlash(`${u.origin}${u.pathname}`); } catch { return null; }
}

/** Hosts the crawler may fetch pages from: the site itself (with and without www), plus any extras. */
export function auditHosts(s: Pick<ISeoSettings, 'baseUrl' | 'allowedHosts'>): string[] {
  const hosts = new Set<string>();
  const base = resolveBaseUrl(s);
  if (base) {
    try {
      const h = new URL(base).hostname.toLowerCase();
      hosts.add(h);
      hosts.add(h.startsWith('www.') ? h.slice(4) : `www.${h}`);
    } catch { /* ignore */ }
  }
  for (const h of [...(process.env.SEO_AUDIT_ALLOWED_HOSTS || '').split(','), ...(s.allowedHosts || [])]) {
    const t = h.trim().toLowerCase();
    if (t) hosts.add(t);
  }
  return [...hosts];
}

export function buildAuditUrl(base: string, path: string): string {
  const p = path === '/' ? '/' : path.startsWith('/') ? path : `/${path}`;
  return `${trimSlash(base)}${p}`;
}

const clamp = (n: unknown, min: number, max: number, def: number): number => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
};

/** Validate an update to the settings, dropping anything unknown or out of range. Returns the fields to $set, or an error message. */
export function sanitizeSettingsUpdate(input: any): { set: Record<string, any> } | { error: string } {
  const set: Record<string, any> = {};
  if (!input || typeof input !== 'object') return { error: 'Nothing to update.' };
  if ('baseUrl' in input) {
    const v = String(input.baseUrl || '').trim();
    if (v) {
      let u: URL;
      try { u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`); } catch { return { error: 'The website address is not a valid URL.' }; }
      if (u.username || u.password) return { error: 'The website address must not contain credentials.' };
      set.baseUrl = trimSlash(`${u.origin}${u.pathname}`);
    } else set.baseUrl = '';
  }
  if ('allowedHosts' in input) {
    if (!Array.isArray(input.allowedHosts)) return { error: 'allowedHosts must be a list.' };
    const hosts = input.allowedHosts.map((h: unknown) => String(h || '').trim().toLowerCase()).filter(Boolean);
    if (hosts.some((h: string) => !/^[a-z0-9.-]+$/.test(h))) return { error: 'Allowed hosts may only contain letters, digits, dots and hyphens.' };
    set.allowedHosts = [...new Set<string>(hosts)].slice(0, 20);
  }
  if ('userAgent' in input) set.userAgent = String(input.userAgent || '').trim().slice(0, 200) || undefined;
  for (const k of ['respectRobotsTxt', 'checkInternalLinks', 'checkExternalLinks', 'pagespeedEnabled', 'renderedModeEnabled', 'issuesFromWarnings'] as const) {
    if (k in input) set[k] = !!input[k];
  }
  if ('requestTimeoutMs' in input) set.requestTimeoutMs = clamp(input.requestTimeoutMs, 3000, 60000, 15000);
  if ('maxHtmlBytes' in input) set.maxHtmlBytes = clamp(input.maxHtmlBytes, 100_000, 10 * 1024 * 1024, 3 * 1024 * 1024);
  if ('concurrency' in input) set.concurrency = clamp(input.concurrency, 1, 5, 2);
  if ('requestDelayMs' in input) set.requestDelayMs = clamp(input.requestDelayMs, 0, 5000, 250);
  if ('maxInternalLinksChecked' in input) set.maxInternalLinksChecked = clamp(input.maxInternalLinksChecked, 0, 200, 40);
  if ('maxExternalLinksChecked' in input) set.maxExternalLinksChecked = clamp(input.maxExternalLinksChecked, 0, 100, 15);
  if ('maxImagesChecked' in input) set.maxImagesChecked = clamp(input.maxImagesChecked, 0, 100, 20);
  if ('dueSoonHours' in input) set.dueSoonHours = clamp(input.dueSoonHours, 1, 24 * 14, 48);
  if ('pagespeedStrategies' in input) {
    const list = Array.isArray(input.pagespeedStrategies) ? input.pagespeedStrategies.filter((x: unknown) => x === 'mobile' || x === 'desktop') : [];
    set.pagespeedStrategies = [...new Set<string>(list)];
  }
  if ('recurrenceMode' in input) {
    if (input.recurrenceMode !== 'reopen' && input.recurrenceMode !== 'new_linked') return { error: 'recurrenceMode must be "reopen" or "new_linked".' };
    set.recurrenceMode = input.recurrenceMode;
  }
  if (!Object.keys(set).length) return { error: 'Nothing to update.' };
  return { set };
}

/** Remember the outcome of the latest call to an optional provider, for the "integration health" panel. Never throws. */
export async function recordIntegration(name: 'pagespeed' | 'rendering', ok: boolean, error?: string): Promise<void> {
  try {
    const now = new Date();
    const set: Record<string, any> = ok
      ? { [`integrations.${name}.lastSuccessAt`]: now }
      : { [`integrations.${name}.lastErrorAt`]: now, [`integrations.${name}.lastError`]: String(error || 'Unknown error').slice(0, 300) };
    await SeoSettings.updateOne({ key: 'default' }, { $set: set }, { upsert: true });
    clearSettingsCache();
  } catch (err) { console.error('[seo/settings] could not record integration state', err); }
}
