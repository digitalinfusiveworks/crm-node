import http from 'http';
import https from 'https';
import { guardedLookup, validateUrl } from './ssrf';

export type FetchErrorType = 'invalid_url' | 'blocked' | 'timeout' | 'network' | 'redirect_loop' | 'too_many_redirects' | 'redirect_blocked';

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD';
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  /** Restricts the first request AND every redirect hop to these hosts. Omit for outbound-link probes. */
  allowedHosts?: string[];
  /** false = stop at the response headers (a HEAD-like probe done with GET). */
  readBody?: boolean;
  accept?: string;
  headers?: Record<string, string>;
}

export interface RedirectHop { from: string; to: string; status: number }

export interface SafeFetchResult {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  body: string;
  bytes: number;
  truncated: boolean;
  finalUrl: string;
  redirects: RedirectHop[];
  timeMs: number;
  contentType: string;
  error?: { type: FetchErrorType; message: string };
}

const DEFAULTS = { timeoutMs: 15000, maxBytes: 3 * 1024 * 1024, maxRedirects: 5 };
const TEXTUAL = /^(text\/|application\/(xhtml\+xml|xml|json|ld\+json|rss\+xml|atom\+xml)|image\/svg\+xml)/i;

function flattenHeaders(h: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  return out;
}

interface Hop { status: number; headers: Record<string, string>; body: string; bytes: number; truncated: boolean }

function once(url: URL, o: Required<Pick<SafeFetchOptions, 'timeoutMs' | 'maxBytes'>> & SafeFetchOptions): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const req = lib.request(
      url,
      {
        method: o.method || 'GET',
        agent: false,
        lookup: guardedLookup as any,
        headers: {
          'user-agent': o.userAgent || 'KeywordsFlySEOAudit/1.0',
          accept: o.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5',
          // Compression is declined on purpose: no decompression means no decompression bombs to defend against.
          'accept-encoding': 'identity',
          ...(o.headers || {}),
        },
      },
      (res) => {
        const headers = flattenHeaders(res.headers);
        const status = res.statusCode || 0;
        const type = headers['content-type'] || '';
        const wantBody = o.readBody !== false && o.method !== 'HEAD' && (TEXTUAL.test(type) || !type) && !(status >= 300 && status < 400);
        if (!wantBody) {
          res.destroy();
          return done(() => resolve({ status, headers, body: '', bytes: Number(headers['content-length']) || 0, truncated: false }));
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        let truncated = false;
        res.on('data', (c: Buffer) => {
          if (truncated) return;
          bytes += c.length;
          if (bytes > o.maxBytes) {
            truncated = true;
            chunks.push(c.subarray(0, Math.max(0, c.length - (bytes - o.maxBytes))));
            res.destroy(); // stop reading — never buffer an unbounded response
            return;
          }
          chunks.push(c);
        });
        const finish = () => done(() => resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8'), bytes: Math.min(bytes, o.maxBytes), truncated }));
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', () => finish());
      },
    );
    // Whole-request deadline (the socket's idle timeout alone does not stop a slow trickle).
    const timer = setTimeout(() => { req.destroy(Object.assign(new Error('timeout'), { code: 'ESEOTIMEOUT' })); }, o.timeoutMs);
    req.on('error', (err: NodeJS.ErrnoException) => done(() => reject(err)));
    req.end();
  });
}

/**
 * A read-only (GET/HEAD) HTTP client for auditing. Follows redirects by hand so that each hop is
 * validated again (scheme, host allow-list, public address), caps the response size and the total time,
 * and never throws — a failure comes back in `error`, so the caller can tell "the page could not be
 * fetched" (not an SEO failure) from "the page was fetched and is wrong".
 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const o = { ...DEFAULTS, ...options };
  const started = Date.now();
  const redirects: RedirectHop[] = [];
  const seen = new Set<string>();
  let current = rawUrl;
  const base = (): Omit<SafeFetchResult, 'ok' | 'error'> => ({
    status: 0, headers: {}, body: '', bytes: 0, truncated: false, finalUrl: current, redirects, timeMs: Date.now() - started, contentType: '',
  });
  const fail = (type: FetchErrorType, message: string, extra: Partial<SafeFetchResult> = {}): SafeFetchResult =>
    ({ ...base(), ...extra, ok: false, timeMs: Date.now() - started, error: { type, message } });

  for (let hop = 0; hop <= o.maxRedirects; hop++) {
    const check = validateUrl(current, { allowedHosts: o.allowedHosts });
    if (!check.ok) {
      const type: FetchErrorType = hop === 0 ? (/audited domains/.test(check.reason || '') ? 'blocked' : /valid URL/.test(check.reason || '') ? 'invalid_url' : 'blocked') : 'redirect_blocked';
      return fail(type, check.reason || 'URL not allowed', redirects.length ? { status: redirects[redirects.length - 1].status } : {});
    }
    if (seen.has(current)) return fail('redirect_loop', 'The redirects form a loop');
    seen.add(current);

    let res: Hop;
    try {
      res = await once(check.url!, o);
    } catch (err: any) {
      if (err?.code === 'ESEOBLOCKED') return fail('blocked', err.message);
      if (err?.code === 'ESEOTIMEOUT') return fail('timeout', `No complete response within ${Math.round(o.timeoutMs / 1000)} seconds`);
      return fail('network', err?.code ? `${err.code}: ${err.message}` : String(err?.message || err));
    }

    const loc = res.headers.location;
    if (res.status >= 300 && res.status < 400 && loc) {
      let next: string;
      try { next = new URL(loc, current).toString(); } catch { return fail('invalid_url', `Bad redirect target "${loc}"`, { status: res.status, headers: res.headers }); }
      redirects.push({ from: current, to: next, status: res.status });
      if (hop === o.maxRedirects) return fail('too_many_redirects', `More than ${o.maxRedirects} redirects`, { status: res.status, headers: res.headers });
      current = next;
      continue;
    }

    return {
      ok: true,
      status: res.status,
      headers: res.headers,
      body: res.body,
      bytes: res.bytes,
      truncated: res.truncated,
      finalUrl: current,
      redirects,
      timeMs: Date.now() - started,
      contentType: res.headers['content-type'] || '',
    };
  }
  return fail('too_many_redirects', `More than ${o.maxRedirects} redirects`);
}

/**
 * Probe a link: HEAD first, then a header-only GET when the server refuses HEAD. Returns the status the
 * link ends on after redirects (0 = could not connect) — used for broken-link and image checks.
 */
export async function probeUrl(url: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const head = await safeFetch(url, { ...opts, method: 'HEAD', readBody: false });
  const refused = head.ok && [403, 404, 405, 429, 501].includes(head.status);
  if (head.ok && !refused) return head;
  if (!head.ok && head.error && ['blocked', 'invalid_url', 'redirect_blocked'].includes(head.error.type)) return head;
  const get = await safeFetch(url, { ...opts, method: 'GET', readBody: false });
  return get.ok || !head.ok ? get : head;
}
