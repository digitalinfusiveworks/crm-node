import { Request, Response, NextFunction } from 'express';
import mongoose, { Schema } from 'mongoose';

// Small fixed-window rate limiter.
//
// Two stores:
//  - memory (default): per process. Fine for one instance and for tests.
//  - shared (MongoDB, no extra infrastructure): one counter per key that every instance sees, so the limits hold
//    behind a load balancer and across restarts (D-23). A limiter uses it when it has a `name` AND the shared store is
//    on: RATE_LIMIT_STORE=shared, or NODE_ENV=production unless RATE_LIMIT_STORE=memory. If the database call fails the
//    limiter falls back to its in-memory count for that request rather than blocking every sign-in.
//
// Behind a reverse proxy, set app.set('trust proxy', ...) so req.ip is the visitor's address and not the proxy's.
interface HitDoc { _id: string; count: number; resetAt: Date }
const RateLimitHit = mongoose.models.RateLimitHit || mongoose.model<HitDoc>(
  'RateLimitHit',
  new Schema<HitDoc>({ _id: { type: String }, count: { type: Number, default: 0 }, resetAt: { type: Date, index: { expireAfterSeconds: 60 } } }, { versionKey: false }),
);

export function sharedStoreEnabled(): boolean {
  const mode = process.env.RATE_LIMIT_STORE;
  if (mode === 'shared') return true;
  if (mode === 'memory') return false;
  return process.env.NODE_ENV === 'production';
}

/** Atomic fixed-window increment shared by every instance: starts a new window when the old one has run out. */
async function sharedHit(id: string, windowMs: number): Promise<{ count: number; resetAt: number }> {
  const now = new Date();
  const next = new Date(now.getTime() + windowMs);
  const expired = { $lte: [{ $ifNull: ['$resetAt', new Date(0)] }, now] };
  const doc: any = await RateLimitHit.findOneAndUpdate(
    { _id: id },
    [{ $set: {
      count: { $cond: [expired, 1, { $add: [{ $ifNull: ['$count', 0] }, 1] }] },
      resetAt: { $cond: [expired, next, '$resetAt'] },
    } }],
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return { count: doc.count, resetAt: new Date(doc.resetAt).getTime() };
}
async function sharedRelease(id: string): Promise<void> {
  await RateLimitHit.updateOne({ _id: id, count: { $gt: 0 } }, { $inc: { count: -1 } });
}
export interface RateLimitOptions {
  windowMs: number;
  max: number;
  message?: string;
  /** Machine-readable error code in the 429 body (with retryAfterSeconds), e.g. 'RATE_LIMITED'. */
  code?: string;
  /** What to count by. Defaults to the caller's IP; use the email for per-account limits. */
  key?: (req: Request) => string;
  /** Names the limiter in the shared store (required there — without it the limiter stays per-process). */
  name?: string;
  /** Count only failed responses (status >= 400): a good login shouldn't use up the budget. */
  skipSuccessful?: boolean;
}

/** Lower-cased, trimmed email from the body — the per-account key for auth limits. */
export function emailKey(prefix: string) {
  return (req: Request): string => {
    const e = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return e ? `${prefix}:${e}` : `${prefix}:ip:${req.ip || 'unknown'}`;
  };
}

export function rateLimit(opts: RateLimitOptions) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // Test-only switch: the API integration suite registers far more accounts from one address than the real limits allow.
    if (process.env.RATE_LIMITS_OFF === 'true') { next(); return; }
    const now = Date.now();
    if (hits.size > 10_000) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    const key = opts.key ? opts.key(req) : (req.ip || 'unknown');
    const sharedId = opts.name && sharedStoreEnabled() ? `${opts.name}:${key}` : null;

    let count = 0;
    let resetAt = 0;
    let usedShared = false;
    if (sharedId) {
      try {
        ({ count, resetAt } = await sharedHit(sharedId, opts.windowMs));
        usedShared = true;
      } catch (err) {
        console.error('[rateLimit] shared store unavailable, using in-memory count', err);
      }
    }
    let entry: { count: number; resetAt: number } | undefined;
    if (!usedShared) {
      const cur = hits.get(key);
      entry = !cur || cur.resetAt <= now ? { count: 0, resetAt: now + opts.windowMs } : cur;
      entry.count += 1;
      hits.set(key, entry);
      ({ count, resetAt } = entry);
    }

    if (count > opts.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));
      res.setHeader('Retry-After', retryAfterSeconds);
      res.status(429).json({ ...(opts.code ? { code: opts.code, retryAfterSeconds } : {}), message: opts.message || 'Too many requests. Try again later.' });
      return;
    }
    if (opts.skipSuccessful) {
      // Hand the slot back once we know the request succeeded.
      res.once('finish', () => {
        if (res.statusCode >= 400) return;
        if (usedShared && sharedId) { void sharedRelease(sharedId).catch(() => undefined); }
        else if (entry && entry.count > 0) entry.count -= 1;
      });
    }
    next();
  };
}
