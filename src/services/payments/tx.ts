/**
 * MongoDB transactions for the money path (BILLING_V2_PLAN.md §7). Atlas runs
 * a replica set, so transactions are available in every real environment.
 * A standalone local mongod can't run them: we fall back to running without a
 * session (logged once) — finalizePayment() is still idempotent there because
 * it claims the payment row first, and the reconcile job finishes anything
 * left half-applied. Set BILLING_TRANSACTIONS=false to force the fallback.
 */
import mongoose, { ClientSession } from 'mongoose';

let unsupportedLogged = false;
let supportCache: Promise<boolean> | null = null;

const UNSUPPORTED_RE = /Transaction numbers are only allowed|replica set|does not support transactions|does not support retryable writes|retryWrites=false/i;

/**
 * True if `err` - or any error it wraps - is MongoDB saying "this server can't do transactions".
 * Newer MongoDB drivers re-wrap the server's "Transaction numbers are only allowed on a replica set member" as
 * "This MongoDB deployment does not support retryable writes", with NO error code on the outer error and the real
 * one tucked inside `originalError`. Looking only at the outer message/code (as this used to) missed it, so on a
 * standalone mongod the fallback never ran and the request failed with a 500.
 */
export function transactionsUnsupported(err: unknown): boolean {
  let e: any = err;
  for (let depth = 0; e && depth < 6; depth++) {
    if (e.code === 20 || e.codeName === 'IllegalOperation' || UNSUPPORTED_RE.test(String(e.message || ''))) return true;
    e = e.originalError ?? e.errorResponse?.originalError ?? e.cause;
  }
  return false;
}

/**
 * Asked once per process: is this a replica-set member or a mongos (transactions work) or a plain standalone mongod
 * (they don't)? If we can't tell, say yes and let the error fallback in inTransaction() catch it.
 */
async function serverSupportsTransactions(): Promise<boolean> {
  if (!supportCache) {
    supportCache = (async () => {
      try {
        const hello: any = await mongoose.connection.db!.admin().command({ hello: 1 });
        return !!hello.setName || hello.msg === 'isdbgrid';
      } catch {
        return true;
      }
    })();
  }
  return supportCache;
}

/** Test hook: forget what we learned about the server. */
export function __resetTransactionSupportCache(): void {
  supportCache = null;
  unsupportedLogged = false;
}

function logUnsupportedOnce(): void {
  if (unsupportedLogged) return;
  console.warn('[mongo] This MongoDB server does not support transactions (it is a standalone mongod) - running without them. Fine for local testing; use a replica set (Atlas, or mongod --replSet) in production.');
  unsupportedLogged = true;
}

export async function inTransaction<T>(fn: (session: ClientSession | undefined) => Promise<T>): Promise<T> {
  // MONGO_TRANSACTIONS=false is the general switch (used by sprint completion too);
  // BILLING_TRANSACTIONS is kept so existing deployments behave the same.
  const off = (v?: string) => String(v || '').toLowerCase() === 'false';
  if (off(process.env.MONGO_TRANSACTIONS) || off(process.env.BILLING_TRANSACTIONS)) return fn(undefined);
  // A standalone mongod can't run transactions: don't even try (this also avoids a slow failed attempt first).
  if (!(await serverSupportsTransactions())) { logUnsupportedOnce(); return fn(undefined); }
  const session = await mongoose.startSession();
  try {
    let out: T | undefined;
    await session.withTransaction(async () => { out = await fn(session); });
    return out as T;
  } catch (err) {
    if (!transactionsUnsupported(err)) throw err;
    logUnsupportedOnce();
    return fn(undefined);
  } finally {
    await session.endSession();
  }
}

/** Thrown inside a transaction when a captured payment must go to SuperAdmin review instead of granting access. */
export class NeedsReviewError extends Error {
  constructor(public reason: string) {
    super(reason);
    this.name = 'NeedsReviewError';
  }
}
