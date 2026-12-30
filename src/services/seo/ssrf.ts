import dns from 'dns';
import net from 'net';

/**
 * Server-side request forgery protection for the audit crawler.
 *
 * The crawler fetches addresses an admin can influence (page paths, links found inside page HTML), so
 * every request is checked three ways: the URL's shape (scheme, port, credentials, allowed host), the
 * host name (no "localhost"-style names), and — most importantly — the IP address the name actually
 * resolves to at connect time (see guardedLookup), which closes the DNS-rebinding gap that a check
 * made before connecting leaves open.
 */

/** Development only: lets the crawler audit http://localhost. Never honoured when NODE_ENV is production. */
export function allowPrivateHosts(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.SEO_AUDIT_ALLOW_PRIVATE_HOSTS === 'true';
}

function v4ToInt(ip: string): number | null {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const part of p) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

// [network, prefix length] — everything that is not a normal public internet address.
const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

export function isBlockedIPv4(ip: string): boolean {
  const n = v4ToInt(ip);
  if (n === null) return true; // unparseable → refuse
  return BLOCKED_V4.some(([net_, bits]) => {
    const base = v4ToInt(net_)!;
    const size = 2 ** (32 - bits);
    return n >= base && n < base + size;
  });
}

function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  // Embedded IPv4 tail (::ffff:1.2.3.4) → two hex groups.
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const n = v4ToInt(tail[1]);
    if (n === null) return null;
    s = s.slice(0, s.length - tail[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

export function isBlockedIPv6(ip: string): boolean {
  const g = expandV6(ip);
  if (!g) return true;
  const allZero = g.every((x) => x === 0);
  if (allZero) return true;                                   // ::  (unspecified)
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 (loopback)
  if ((g[0] & 0xfe00) === 0xfc00) return true;                // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true;                // fe80::/10 link local
  if ((g[0] & 0xff00) === 0xff00) return true;                // ff00::/8 multicast
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible: judge by the embedded v4 address.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isBlockedIPv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;          // 64:ff9b::/96 NAT64 — could reach a private v4
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;        // documentation range
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return isBlockedIPv4(ip);
  if (kind === 6) return isBlockedIPv6(ip);
  return true;
}

const BLOCKED_NAME = /(^|\.)(localhost|local|internal|intranet|corp|home|lan)$/i;

export interface UrlCheck { ok: boolean; reason?: string; url?: URL }

/**
 * Is this a URL the crawler may even attempt? `allowedHosts` (lower-case host names) restricts the
 * target to the site being audited; leave it out for outbound-link probes, which may go anywhere public.
 */
export function validateUrl(raw: string, opts: { allowedHosts?: string[] } = {}): UrlCheck {
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reason: 'Not a valid URL' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: `Only http and https are allowed (got ${url.protocol})` };
  if (url.username || url.password) return { ok: false, reason: 'URLs with credentials are not allowed' };
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return { ok: false, reason: 'URL has no host' };
  const dev = allowPrivateHosts();
  if (!dev) {
    if (url.port && url.port !== '80' && url.port !== '443') return { ok: false, reason: `Port ${url.port} is not allowed` };
    if (BLOCKED_NAME.test(host)) return { ok: false, reason: `Host "${host}" is an internal name` };
    if (net.isIP(host) && isBlockedIp(host)) return { ok: false, reason: 'Private, loopback and link-local addresses are blocked' };
  }
  if (opts.allowedHosts && !opts.allowedHosts.map((h) => h.toLowerCase()).includes(host)) {
    return { ok: false, reason: `Host "${host}" is not one of the audited domains` };
  }
  return { ok: true, url };
}

/**
 * dns.lookup replacement used as the socket's `lookup`: the address that passes this check is the very
 * address the connection is made to, so a name that answers with a public IP first and a private one
 * second (DNS rebinding) cannot be used to reach the internal network.
 */
export function guardedLookup(
  hostname: string,
  options: any,
  callback: (err: NodeJS.ErrnoException | null, address?: any, family?: number) => void,
): void {
  const opts = typeof options === 'function' ? {} : options || {};
  const cb = typeof options === 'function' ? options : callback;
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = (addresses as unknown as dns.LookupAddress[]) || [];
    const usable = allowPrivateHosts() ? list : list.filter((a) => !isBlockedIp(a.address));
    if (usable.length === 0) {
      const e: NodeJS.ErrnoException = new Error(`Blocked: ${hostname} resolves only to non-public addresses`);
      e.code = 'ESEOBLOCKED';
      return cb(e);
    }
    if (opts.all) return cb(null, usable);
    return cb(null, usable[0].address, usable[0].family);
  });
}

/** Resolve a host and say whether every address is public — for places that cannot use guardedLookup (a headless browser). */
export async function hostIsPublic(hostname: string): Promise<boolean> {
  if (allowPrivateHosts()) return true;
  const h = hostname.replace(/^\[|\]$/g, '');
  if (BLOCKED_NAME.test(h)) return false;
  if (net.isIP(h)) return !isBlockedIp(h);
  try {
    const all = await dns.promises.lookup(h, { all: true });
    return all.length > 0 && all.every((a) => !isBlockedIp(a.address));
  } catch {
    return false;
  }
}
