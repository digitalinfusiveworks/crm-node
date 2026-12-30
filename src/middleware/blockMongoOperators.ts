import { NextFunction, Request, Response } from 'express';
import { findUnsafeKey, UnsafeKeyOptions } from '../utils/untrustedInput';

/**
 * Refuses requests whose body or query string carry MongoDB operator keys
 * ("$ne", "$where", ...) or the discriminator key ("__t").
 *
 * Why (CVE-2026-125119): mongoose's `sanitizeFilter` option is the built-in
 * defence against query-selector injection - `{ password: { $ne: null } }`
 * matching every account. In mongoose < 9.11.4 the *connection-level* form of
 * that option was silently ignored. This app never relied on it (no sanitizeFilter
 * anywhere, plain mongoose.connect(uri)), and global sanitizeFilter would break
 * the app's own `$in` / `$ne` queries, so the guard lives here instead: a client
 * never has a reason to send "$"-keys, and a controller that forgets a
 * `typeof x === 'string'` check can no longer be turned into an operator query.
 *
 * Works on parsed JSON bodies and on urlencoded / query-string objects
 * (`?email[$ne]=x`). Raw Buffers (payment webhooks) and text bodies are not
 * objects and pass through untouched.
 */
/** mongoose's default discriminator key. */
export const DISCRIMINATOR_KEY = '__t';

export const REQUEST_GUARD_OPTIONS: UnsafeKeyOptions = {
  prototypeKeys: false,
  dottedKeys: false,
  operatorKeys: true,
  // "__t" is mongoose's default discriminator key (CVE-2026-125116). A client has
  // no reason to send it; mongoose < 9.11.4 trusted its value when picking a
  // model, so "__t":"constructor" could crash a request or slip past casting.
  bannedKeys: [DISCRIMINATOR_KEY],
  // Generous: this only stops pathological payloads, not big legitimate ones
  // (blog posts, 5,000-id performance rosters).
  maxDepth: 64,
  maxNodes: 1_000_000,
};

export function blockMongoOperators(req: Request, res: Response, next: NextFunction): void {
  for (const where of ['body', 'query'] as const) {
    const finding = findUnsafeKey(req[where], REQUEST_GUARD_OPTIONS);
    if (!finding) continue;
    const keyProblem = finding.reason === 'operator-key' || finding.reason === 'banned-key';
    res.status(400).json({
      message: keyProblem ? 'Request contains a field name that is not allowed' : 'Request is too large or too deeply nested',
      ...(keyProblem ? { field: `${where}.${finding.path}` } : {}),
    });
    return;
  }
  next();
}
