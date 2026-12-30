import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { LIMITS } from '../../config/marketing';
import { MarketingError, fail } from './errors';

// ── Request id ──────────────────────────────────────────────────────────────
export function requestId(req: Request, res: Response, next: NextFunction): void {
  // The app-wide logger (captureServerErrors) may already have stamped this request. Reuse that id, so the "Reference" a person is
  // shown is the SAME id the error log stores — otherwise support could never find the row from what the user quotes.
  const stamped = res.getHeader('X-Request-Id');
  const candidate = typeof stamped === 'string' ? stamped : req.headers['x-request-id'];
  const id = typeof candidate === 'string' && /^[A-Za-z0-9_.-]{8,64}$/.test(candidate) ? candidate : `req_${crypto.randomBytes(8).toString('hex')}`;
  (req as any).requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}

// ── Envelope: { data, meta } ────────────────────────────────────────────────
export function ok(res: Response, data: unknown, meta: Record<string, unknown> = {}, status = 200): void {
  res.status(status).json({ data, meta: { requestId: (res.req as any)?.requestId ?? null, nextCursor: null, ...meta } });
}
export const created = (res: Response, data: unknown, meta: Record<string, unknown> = {}): void => ok(res, data, meta, 201);
export const accepted = (res: Response, data: unknown, meta: Record<string, unknown> = {}): void => ok(res, data, meta, 202);

// ── Identity ────────────────────────────────────────────────────────────────
export interface Actor { id: string; model: 'User' | 'TeamMember'; isOwner: boolean }

/** The workspace comes ONLY from the verified token (middleware/auth.ts), never from the request. */
export function workspaceOf(req: Request): string {
  const ws = (req as any).workspaceId;
  if (!ws) return fail('FORBIDDEN', 'A workspace account is required');
  return String(ws);
}
export function actorOf(req: Request): Actor {
  const accountType = (req as any).accountType;
  return { id: String((req as any).userId), model: accountType === 'member' ? 'TeamMember' : 'User', isOwner: accountType === 'owner' };
}

// ── Cursor pagination ───────────────────────────────────────────────────────
// Opaque cursor = base64url({ t: <sort value ISO>, id }). Stable when rows are
// inserted mid-scroll, which offset paging is not.
export function parseLimit(v: unknown, fallback: number = LIMITS.PAGE_DEFAULT): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), LIMIT_MAX);
}
const LIMIT_MAX = LIMITS.PAGE_MAX;

export function encodeCursor(t: Date | string, id: unknown): string {
  return Buffer.from(JSON.stringify({ t: new Date(t).toISOString(), id: String(id) })).toString('base64url');
}
export function decodeCursor(c: unknown): { t: Date; id: string } | null {
  if (typeof c !== 'string' || !c) return null;
  try {
    const o = JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
    const t = new Date(o.t);
    if (Number.isNaN(t.getTime()) || !/^[a-f0-9]{24}$/i.test(String(o.id))) return null;
    return { t, id: String(o.id) };
  } catch { return null; }
}

/**
 * Mongo filter fragment continuing a descending (field desc, _id desc) scan after `cursor`.
 * An undecodable cursor is a client error, not "start over" (that would loop a buggy client forever).
 */
export function afterCursor(cursor: unknown, field: string): Record<string, any> {
  if (cursor === undefined || cursor === null || cursor === '') return {};
  const c = decodeCursor(cursor);
  if (!c) return fail('VALIDATION_ERROR', 'cursor is not valid', { field: 'cursor' });
  return { $or: [{ [field]: { $lt: c.t } }, { [field]: c.t, _id: { $lt: c.id } }] };
}

/** Rows were fetched with limit+1; trim and build nextCursor. */
export function pageOf<T extends Record<string, any>>(rows: T[], limit: number, field: string): { items: T[]; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, nextCursor: hasMore && last ? encodeCursor(last[field], last._id) : null };
}

export { MarketingError };
