import { Response } from 'express';
import { MarketingErrorCode } from '../../config/marketing';

/**
 * One error type for the whole module (handover §14). `message` is ALWAYS safe
 * to show a user: never a stack trace, never a raw provider response, never a
 * token. Anything diagnostic goes in the server log, keyed by requestId.
 */
export const STATUS_BY_CODE: Record<MarketingErrorCode, number> = {
  VALIDATION_ERROR: 400, FORBIDDEN: 403, UNAUTHENTICATED: 401, RESOURCE_NOT_FOUND: 404,
  CONNECTION_REAUTH_REQUIRED: 409, PROVIDER_PERMISSION_MISSING: 403, PROVIDER_RATE_LIMITED: 429,
  PROVIDER_UNAVAILABLE: 502, PROVIDER_NOT_ENABLED: 409, PROVIDER_REJECTED: 422, UNSUPPORTED_CAPABILITY: 422,
  MEDIA_VALIDATION_FAILED: 422, APPROVAL_REQUIRED: 409, POST_ALREADY_PUBLISHED: 409, ACTION_ALREADY_QUEUED: 409,
  CONSENT_REQUIRED: 422, RECIPIENT_OPTED_OUT: 422, QUOTA_EXCEEDED: 429, INSUFFICIENT_CREDITS: 402, VERSION_CONFLICT: 409, INVALID_STATE: 409,
  MESSAGING_WINDOW_CLOSED: 422, TEMPLATE_NOT_APPROVED: 422, MARKETING_PAUSED: 423, AI_DISABLED: 403,
  AI_UNAVAILABLE: 502, IDEMPOTENCY_KEY_REUSED: 422, OAUTH_STATE_INVALID: 400, WEBHOOK_SIGNATURE_INVALID: 401,
  RATE_LIMITED: 429, INTERNAL_ERROR: 500,
};

export class MarketingError extends Error {
  readonly code: MarketingErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;
  constructor(code: MarketingErrorCode, message: string, details: Record<string, unknown> = {}, status?: number) {
    super(message);
    this.name = 'MarketingError';
    this.code = code;
    this.status = status ?? STATUS_BY_CODE[code] ?? 500;
    this.details = details;
  }
}

export const fail = (code: MarketingErrorCode, message: string, details?: Record<string, unknown>): never => {
  throw new MarketingError(code, message, details);
};
export const invalid = (field: string, message: string): never => fail('VALIDATION_ERROR', message, { field });
export const notFound = (what: string): never => fail('RESOURCE_NOT_FOUND', `${what} not found`);

export function errorBody(err: MarketingError, requestId?: string) {
  return { error: { code: err.code, message: err.message, requestId: requestId ?? null, details: err.details } };
}

/** Translate anything thrown in a controller into the standard error envelope. */
export function sendError(res: Response, err: any, tag: string): void {
  const requestId = (res.req as any)?.requestId as string | undefined;
  if (err instanceof MarketingError) {
    if (err.status >= 500) console.error(tag, requestId, err.code, err.message);
    if (err.code === 'PROVIDER_RATE_LIMITED' && typeof err.details.retryAfterSeconds === 'number') {
      res.setHeader('Retry-After', String(err.details.retryAfterSeconds));
    }
    res.status(err.status).json(errorBody(err, requestId));
    return;
  }
  if (err?.name === 'ValidationError') {
    const messages = Object.values(err.errors ?? {}).map((e: any) => e.message);
    res.status(400).json(errorBody(new MarketingError('VALIDATION_ERROR', messages.join('; ') || 'Validation failed', { fields: Object.keys(err.errors ?? {}) }), requestId));
    return;
  }
  if (err?.name === 'CastError') {
    res.status(400).json(errorBody(new MarketingError('VALIDATION_ERROR', `Invalid value for "${err.path}"`, { field: err.path }), requestId));
    return;
  }
  if (err?.code === 11000) {
    const field = Object.keys(err.keyPattern ?? err.keyValue ?? {}).find((k) => k !== 'workspaceId') || 'field';
    res.status(409).json(errorBody(new MarketingError('VALIDATION_ERROR', `A record with that ${field} already exists`, { field }, 409), requestId));
    return;
  }
  // Unknown: log everything server-side, tell the client nothing it could leak.
  console.error(tag, requestId, err);
  res.status(500).json(errorBody(new MarketingError('INTERNAL_ERROR', 'Something went wrong. Quote the request id if you contact support.'), requestId));
}
