import crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import cron from 'node-cron';
import mongoose from 'mongoose';
import type { Request, Response } from 'express';
import ErrorLog from '../models/ErrorLog';

const SENSITIVE_KEY = /pass(word)?|token|secret|otp|authorization|cookie|card|cvv|cvc|signature|api[-_]?key|private/i;
const MAX_STR = 500;
const MAX_JSON = 8000;
// Raw-body gateway webhooks carry payment data — never persist their payloads.
const NO_BODY_PATHS = [/^\/api\/webhooks/, /^\/api\/v1\/webhooks/, /^\/api\/v1\/marketing\/webhooks/];

function redact(value: any, depth = 0): any {
  if (value == null) return value;
  if (typeof value === 'string') return value.length > MAX_STR ? value.slice(0, MAX_STR) + '…' : value;
  if (typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return '[binary]';
  if (depth >= 4) return '[depth-limit]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value).slice(0, 50)) {
    out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
  }
  return out;
}

function limit(value: any) {
  if (value === undefined) return undefined;
  const r = redact(value);
  try {
    return JSON.stringify(r).length > MAX_JSON ? { _truncated: true } : r;
  } catch {
    return { _unserializable: true };
  }
}

function fingerprint(parts: Array<string | number | undefined>, message: string): string {
  // Strip ids/numbers so "Cast to ObjectId failed for 65f…" groups with its siblings.
  const norm = message.replace(/[0-9a-f]{24}/gi, ':id').replace(/\d+/g, 'N').slice(0, 200);
  return crypto.createHash('sha1').update([...parts, norm].join('|')).digest('hex').slice(0, 16);
}

function asError(e: unknown): { name?: string; message?: string; stack?: string } {
  if (e instanceof Error) return { name: e.name, message: e.message, stack: e.stack };
  if (e == null) return {};
  return { message: typeof e === 'string' ? e : JSON.stringify(e).slice(0, MAX_STR) };
}

async function save(doc: Record<string, any>): Promise<void> {
  try {
    if (mongoose.connection.readyState !== 1) {
      // DB is down: stdout is the only sink left. One JSON line so log shippers can pick it up.
      console.warn('[error-log:db-down]', JSON.stringify({ ...doc, stack: undefined }));
      return;
    }
    await ErrorLog.create({ ...doc, env: process.env.NODE_ENV });
  } catch (e: any) {
    // Logging must never take the request (or the process) down with it.
    console.warn('[error-log] failed to persist:', e?.message);
  }
}

export async function recordHttpError(args: {
  req: Request;
  res: Response;
  requestId: string;
  durationMs: number;
  error?: unknown;
  responseBody?: unknown;
}): Promise<void> {
  const { req, res, requestId, durationMs, error, responseBody } = args;
  const err = asError(error);
  const path = req.originalUrl.split('?')[0];
  const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : undefined;
  const message = err.message || (responseBody as any)?.message || `HTTP ${res.statusCode}`;
  const skipBody = NO_BODY_PATHS.some((re) => re.test(path));

  await save({
    source: 'http',
    level: 'error',
    statusCode: res.statusCode,
    method: req.method,
    path,
    route,
    message: String(message).slice(0, 1000),
    errorName: err.name,
    stack: err.stack?.slice(0, 6000),
    responseBody: limit(responseBody),
    requestId,
    userId: (req as any).userId,
    workspaceId: (req as any).workspaceId ? String((req as any).workspaceId) : undefined,
    accountType: (req as any).accountType,
    ip: req.ip,
    userAgent: req.headers['user-agent']?.slice(0, 300),
    query: limit(req.query),
    body: skipBody ? undefined : limit(req.body),
    durationMs,
    fingerprint: fingerprint([req.method, route ?? path, res.statusCode, err.name], String(message)),
  });
}

/** Uncaught exceptions / unhandled rejections. */
export async function recordProcessError(kind: string, error: unknown, level: 'error' | 'fatal' = 'error') {
  const err = asError(error);
  const message = err.message || kind;
  await save({
    source: 'process', level, message: `${kind}: ${message}`.slice(0, 1000),
    errorName: err.name, stack: err.stack?.slice(0, 6000),
    fingerprint: fingerprint([kind, err.name], message),
  });
}

/** Failed cron job run. */
export async function recordJobError(jobName: string, error: unknown) {
  const err = asError(error);
  const message = err.message || 'job failed';
  await save({
    source: 'job', level: 'error', jobName, message: message.slice(0, 1000),
    errorName: err.name, stack: err.stack?.slice(0, 6000),
    fingerprint: fingerprint(['job', jobName, err.name], message),
  });
}

// ─── request / job context ────────────────────────────────────────────────
// Lets console.error(tag, err) calls — which is how most handlers and jobs
// report failures — be attributed to the request or job that was running.
type JobCtx = { name: string; count: number; last?: unknown };
type Ctx = { error?: unknown; job?: JobCtx };
const als = new AsyncLocalStorage<Ctx>();
const MAX_JOB_ERRORS_PER_RUN = 5; // a job looping over 10k records must not write 10k rows

/** Used by the HTTP middleware: errors console.error'd inside `fn` land on `ctx.error`. */
export function runWithRequestContext<T>(ctx: { error?: unknown }, fn: () => T): T {
  patchConsoleError();
  return als.run(ctx as Ctx, fn);
}

let patched = false;
export function patchConsoleError(): void {
  if (patched) return;
  patched = true;
  const original = console.error.bind(console);
  console.error = (...args: any[]) => {
    const ctx = als.getStore();
    if (ctx) {
      const e = args.find((a) => a instanceof Error);
      if (e) {
        ctx.error = e;
        if (ctx.job && ctx.job.count++ < MAX_JOB_ERRORS_PER_RUN) {
          ctx.job.last = e;
          void recordJobError(ctx.job.name, e);
        }
      }
    }
    original(...args);
  };
}

/**
 * Wrap a scheduled callback. Logs (a) anything it throws and (b) any Error it
 * console.error()s while running — including from fire-and-forget calls it
 * starts — then swallows throws as node-cron already did.
 */
export function withJobLogging<A extends any[]>(jobName: string, fn: (...a: A) => unknown | Promise<unknown>) {
  return async (...args: A) => {
    patchConsoleError();
    const job: JobCtx = { name: jobName, count: 0 };
    try {
      await als.run({ job }, () => fn(...args));
    } catch (e) {
      console.error(`[job:${jobName}]`, e);
      if (job.last !== e) await recordJobError(jobName, e);
    }
  };
}

function jobNameFromStack(expr: string): string {
  const frames = (new Error().stack || '').split('\n').slice(2);
  for (const f of frames) {
    const m = f.match(/[\\/](?:jobs|services|utils)[\\/](?:.*[\\/])?([\w.-]+?)\.(?:ts|js)/);
    if (m && m[1] !== 'errorLogService') return `${m[1]}@${expr}`;
  }
  return `cron@${expr}`;
}

/**
 * Call once at startup (index.ts), before the jobs start. Every
 * cron.schedule() callback in the codebase is then wrapped with
 * withJobLogging — no per-job edits needed.
 */
export function installCronLogging(): void {
  const c: any = cron;
  if (c.__errorLogInstalled) return;
  const original = c.schedule.bind(c);
  c.schedule = (expr: string, fn: any, options?: any) =>
    original(expr, typeof fn === 'function' ? withJobLogging(jobNameFromStack(expr), fn) : fn, options);
  c.__errorLogInstalled = true;
}
