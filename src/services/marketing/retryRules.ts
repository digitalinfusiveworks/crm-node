import { MarketingErrorCode } from '../../config/marketing';
import { redactSecrets } from './tokenCrypto';

/**
 * How a failed provider call is classified (handover §10). The class decides
 * everything downstream: whether to retry, whether to mark the connection as
 * needing re-authorisation, what the user is told, and — crucially — whether it
 * is safe to retry at all.
 */
export type FailureClass =
  | 'transient'     // 5xx / temporary — retry with backoff
  | 'rate_limit'    // honour Retry-After, then retry
  | 'auth'          // token expired/revoked — retrying is pointless; needs re-auth
  | 'permission'    // a scope/role is missing
  | 'validation'    // the provider rejected the content
  | 'policy'        // blocked for policy reasons
  | 'permanent'     // anything else we shouldn't retry
  | 'uncertain';    // the provider MAY have accepted the request — never retry blindly

export interface ProviderFailureInput {
  /** HTTP status, when a response arrived. */
  status?: number;
  /** Provider error code (Meta's `error.code`). */
  code?: number | string;
  subcode?: number | string;
  /** Provider's short reason string (Google `errors[0].reason`, e.g. quotaExceeded). */
  reason?: string;
  message?: string;
  retryAfterHeader?: string | null;
  /** A network error before any response. */
  networkError?: 'dns' | 'connect' | 'timeout' | 'reset' | 'unknown';
  /** True if the request body had been fully sent before the failure. */
  requestSent?: boolean;
  /** Is repeating this call harmless on the provider side? Reads and idempotent writes: yes; a publish: no. */
  idempotentCall?: boolean;
}

export interface FailureClassification {
  failureClass: FailureClass;
  retryable: boolean;
  errorCode: MarketingErrorCode;
  /** Safe to show to a user and to store on the post target. */
  safeMessage: string;
  retryAfterSeconds?: number;
  httpStatus?: number;
}

// Meta Graph API error codes (https://developers.facebook.com/docs/graph-api/guides/error-handling)
const META_RATE_LIMIT = new Set([4, 17, 32, 341, 613, 80001, 80002, 80003, 80004, 80006, 80008, 130429, 131048, 131056]);
const META_AUTH = new Set([102, 190]);
const META_PERMISSION = new Set([10, 200, 201, 299, 3, 283, 1349]);
const META_POLICY = new Set([368, 131047, 131026, 131051]);
const META_TRANSIENT = new Set([1, 2, 341, 131000]);

export function parseRetryAfter(h: string | null | undefined, now: Date = new Date()): number | undefined {
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, Math.ceil(secs));
  const when = Date.parse(h);
  return Number.isNaN(when) ? undefined : Math.max(0, Math.ceil((when - now.getTime()) / 1000));
}

export function classifyProviderFailure(f: ProviderFailureInput): FailureClassification {
  const code = f.code !== undefined ? Number(f.code) : undefined;
  const retryAfterSeconds = parseRetryAfter(f.retryAfterHeader);
  const done = (failureClass: FailureClass, retryable: boolean, errorCode: MarketingErrorCode, safeMessage: string, extra: Partial<FailureClassification> = {}): FailureClassification =>
    ({ failureClass, retryable, errorCode, safeMessage, httpStatus: f.status, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}), ...extra });

  // No response at all.
  if (f.networkError) {
    // The request never left the building → certainly safe to retry.
    if (f.networkError === 'dns' || f.networkError === 'connect') return done('transient', true, 'PROVIDER_UNAVAILABLE', 'The platform could not be reached. We will try again.');
    // It may have been processed. A read can be repeated; a publish must be reconciled first.
    if (f.idempotentCall || f.requestSent === false) return done('transient', true, 'PROVIDER_UNAVAILABLE', 'The platform did not answer in time. We will try again.');
    return done('uncertain', false, 'PROVIDER_UNAVAILABLE', 'The platform did not confirm whether the post went out. We are checking before trying again.');
  }

  if (f.status === 401 || (code !== undefined && META_AUTH.has(code))) {
    return done('auth', false, 'CONNECTION_REAUTH_REQUIRED', 'This account needs to be reconnected.');
  }
  // Google reports quota exhaustion as 403 + reason; it is a limit, not a missing permission.
  if (f.reason && /^(quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded)$/i.test(f.reason)) {
    return done('rate_limit', true, 'PROVIDER_RATE_LIMITED', 'The platform quota for this account is used up for now. We will retry later.');
  }
  // The platform's plan / API tier does not include this action (e.g. X API access tiers). Not retryable, and said plainly.
  if (f.status === 402) return done('permanent', false, 'PROVIDER_REJECTED', 'The platform plan or API tier for this account does not include this action.');
  if (f.status === 429 || (code !== undefined && META_RATE_LIMIT.has(code))) {
    return done('rate_limit', true, 'PROVIDER_RATE_LIMITED', 'The platform is limiting requests. We will retry shortly.');
  }
  if (code !== undefined && META_POLICY.has(code)) {
    return done('policy', false, 'PROVIDER_REJECTED', 'The platform blocked this for policy reasons. Review the content and the account status.');
  }
  if (f.status === 403 || (code !== undefined && META_PERMISSION.has(code))) {
    return done('permission', false, 'PROVIDER_PERMISSION_MISSING', 'Cubigent is missing a permission on this account. Reconnect it and accept all requested permissions.');
  }
  if (f.status !== undefined && f.status >= 500) {
    // A 5xx on a publish may have been processed before failing — same rule as a timeout.
    if (f.idempotentCall) return done('transient', true, 'PROVIDER_UNAVAILABLE', 'The platform had a temporary problem. We will try again.');
    return done('uncertain', false, 'PROVIDER_UNAVAILABLE', 'The platform had a problem and did not confirm the post. We are checking before trying again.');
  }
  if (code !== undefined && META_TRANSIENT.has(code)) {
    return done('transient', true, 'PROVIDER_UNAVAILABLE', 'The platform had a temporary problem. We will try again.');
  }
  if (f.status === 400 || f.status === 422 || f.status === 404 || (code !== undefined && (code === 100 || code === 36000))) {
    return done('validation', false, 'PROVIDER_REJECTED', 'The platform rejected this content. Check the caption and media and try again.');
  }
  return done('permanent', false, 'PROVIDER_REJECTED', 'The platform could not complete this request.');
}

/**
 * Exponential backoff with full jitter: base · 2^(attempt-1), capped, then a random
 * point in [0, that]. A provider's Retry-After is a FLOOR — never retry sooner.
 */
export function backoffMs(attempt: number, opts: { retryAfterSeconds?: number; baseMs?: number; capMs?: number; random?: () => number } = {}): number {
  const base = opts.baseMs ?? 30_000;
  const cap = opts.capMs ?? 60 * 60_000;
  const ceiling = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.floor((opts.random ?? Math.random)() * ceiling);
  const floor = (opts.retryAfterSeconds ?? 0) * 1000;
  return Math.max(jittered, floor, 1000);
}

export const safeErrorFromUnknown = (err: unknown): string => redactSecrets((err as any)?.message || 'Unexpected error').slice(0, 300);
