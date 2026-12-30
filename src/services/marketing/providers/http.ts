import { ProviderFailureInput } from '../retryRules';
import { redactSecrets } from '../tokenCrypto';
import { ProviderHttpError } from './types';

/**
 * The only place provider adapters touch the network. It exists so that:
 *   - every call has a timeout;
 *   - errors become ProviderHttpError carrying a ProviderFailureInput (status, the
 *     provider's error code, Retry-After, whether the request had been sent) — the
 *     input retryRules.classifyProviderFailure needs;
 *   - no token can leak into a message: bodies and URLs are redacted before they
 *     are attached to anything;
 *   - tests replace the transport with setProviderFetch() — adapters are exercised
 *     against canned provider responses without a network.
 */
/** `body` is a string for JSON/form calls, or a stream/bytes for media uploads; `duplex: 'half'` is required by fetch for a stream body. */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: any; duplex?: 'half'; signal?: AbortSignal }) => Promise<{ status: number; ok: boolean; headers: { get(n: string): string | null }; text(): Promise<string>; body?: any }>;

let transport: FetchLike = (url, init) => fetch(url, init as any) as any;
export function setProviderFetch(fn: FetchLike | null): void { transport = fn ?? ((url, init) => fetch(url, init as any) as any); }

export interface CallOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  token?: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  /** A media body (stream or bytes) for an upload. The caller sets Content-Type / Content-Length / Content-Range. */
  rawBody?: any;
  form?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Repeating this call is harmless (reads, and writes the provider de-duplicates). A publish is NOT. */
  idempotent?: boolean;
}

export interface ProviderResponse<T = any> { status: number; headers: { get(n: string): string | null }; body: T }

export async function providerCall<T = any>(url: string, o: CallOptions = {}): Promise<ProviderResponse<T>> {
  const u = new URL(url);
  for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
  const headers: Record<string, string> = { Accept: 'application/json', ...(o.headers ?? {}) };
  if (o.token) headers.Authorization = `Bearer ${o.token}`; // header, never the query string: URLs end up in logs
  let body: any;
  if (o.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json); }
  else if (o.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(Object.entries(o.form).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
  }
  else if (o.rawBody !== undefined) body = o.rawBody;
  const method = o.method ?? (body ? 'POST' : 'GET');
  const idempotent = o.idempotent ?? method === 'GET';

  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await transport(u.toString(), { method, headers, body, ...(o.rawBody !== undefined && typeof o.rawBody !== 'string' && !Buffer.isBuffer(o.rawBody) ? { duplex: 'half' as const } : {}), signal: AbortSignal.timeout(o.timeoutMs ?? 30_000) });
  } catch (err: any) {
    const name = String(err?.name || '');
    const code = String(err?.cause?.code || err?.code || '');
    const networkError: ProviderFailureInput['networkError'] =
      /ENOTFOUND|EAI_AGAIN/.test(code) ? 'dns' : /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/.test(code) ? 'connect'
        : name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : /ECONNRESET|EPIPE|UND_ERR/.test(code) ? 'reset' : 'unknown';
    // For dns/connect the request never left; for the rest it may have.
    throw new ProviderHttpError({ networkError, requestSent: networkError !== 'dns' && networkError !== 'connect', idempotentCall: idempotent }, redactSecrets(`Network error (${networkError})`));
  }

  const text = await res.text();
  let parsed: any = null;
  if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
  if (!res.ok) {
    const e = parsed?.error ?? parsed ?? {};
    // Error shapes differ: Meta { error:{message,code} } · Google { error:{message,errors:[{reason}]} } · X problem+json { title, detail } · TikTok { error:{code:'string',message} } · OAuth { error, error_description }.
    const msg = typeof e.message === 'string' ? e.message : typeof e.detail === 'string' ? e.detail : typeof e.error_description === 'string' ? e.error_description : typeof e.title === 'string' ? e.title : text.slice(0, 200);
    throw new ProviderHttpError({
      status: res.status,
      code: e.code ?? e.error_code,
      subcode: e.error_subcode,
      reason: typeof e.errors?.[0]?.reason === 'string' ? e.errors[0].reason : typeof e.reason === 'string' ? e.reason : typeof e.status === 'string' ? e.status : undefined,
      message: redactSecrets(msg),
      retryAfterHeader: res.headers.get('retry-after'),
      idempotentCall: idempotent,
    }, redactSecrets(`Provider returned HTTP ${res.status}`));
  }
  return { status: res.status, headers: res.headers, body: parsed as T };
}


/**
 * Opens a media file (a short-lived signed URL) as a STREAM, so a large video is piped to the provider instead of being
 * held in memory. Returns the length when the storage layer reports it (YouTube/TikTok need it up front).
 */
export async function providerStream(url: string, o: { timeoutMs?: number } = {}): Promise<{ body: any; length: number | null; contentType: string | null }> {
  let res: Awaited<ReturnType<FetchLike>>;
  try { res = await transport(url, { method: 'GET', headers: {}, signal: AbortSignal.timeout(o.timeoutMs ?? 10 * 60_000) }); }
  catch { throw new ProviderHttpError({ networkError: 'connect', requestSent: false, idempotentCall: true }, 'Could not read the media file.'); }
  if (!res.ok) throw new ProviderHttpError({ status: res.status, message: 'Could not read the media file from storage.', idempotentCall: true }, 'Could not read the media file.');
  const len = Number(res.headers.get('content-length'));
  return { body: res.body ?? Buffer.from(await res.text()), length: Number.isFinite(len) && len > 0 ? len : null, contentType: res.headers.get('content-type') };
}
