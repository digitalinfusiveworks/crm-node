/**
 * URL normalization + external-URL detection for the Internal Link Assistant.
 * See internal-link-assistant-developer-guide.md § 8 (URL Normalization) and
 * § 7.3 (External URL rejection).
 *
 * Scope note: normalizes protocol, host, trailing slash, duplicate slashes,
 * fragment, and casing of the path is preserved (paths are often
 * case-sensitive). Query parameters are kept as-is (not stripped) — the
 * guide says not to remove meaningful query params, and deciding which ones
 * are "meaningful" needs a site-specific policy this pass doesn't have.
 */

export interface NormalizedUrl {
  /** Always a path starting with "/", e.g. "/crm" — usable as a stored, comparable key. */
  normalized: string;
  /** True if the URL points to a different host than SITE_URL. */
  isExternal: boolean;
  /** True if the raw input couldn't be parsed as a URL or path at all. */
  isInvalid: boolean;
}

function getSiteHost(): string | null {
  const site = process.env.SITE_URL;
  if (!site) return null;
  try {
    return new URL(site).host.toLowerCase();
  } catch {
    return null;
  }
}

export function normalizeInternalUrl(raw: string): NormalizedUrl {
  const input = (raw || '').trim();
  if (!input) return { normalized: '', isExternal: false, isInvalid: true };

  let host: string | null = null;
  let pathname: string;
  let search = '';

  try {
    if (/^https?:\/\//i.test(input)) {
      const u = new URL(input);
      host = u.host.toLowerCase();
      pathname = u.pathname;
      search = u.search || '';
    } else {
      // Relative path — parse against a dummy base just to normalize
      // duplicate slashes / dot segments safely, discard the base after.
      const u = new URL(input, 'http://internal.invalid');
      pathname = u.pathname;
      search = u.search || '';
    }
  } catch {
    return { normalized: '', isExternal: false, isInvalid: true };
  }

  // Collapse duplicate slashes, ensure single leading slash, strip trailing
  // slash except for the root path itself.
  pathname = pathname.replace(/\/{2,}/g, '/');
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;

  const normalized = `${pathname}${search}`;

  const siteHost = getSiteHost();
  const isExternal = host !== null && siteHost !== null && host !== siteHost;
  // If we can't resolve SITE_URL at all, be conservative and treat any
  // absolute URL with a host as external rather than silently allowing it.
  const isExternalFallback = host !== null && siteHost === null;

  return { normalized, isExternal: isExternal || isExternalFallback, isInvalid: false };
}
