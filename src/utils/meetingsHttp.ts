import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { bookingPagesEnabled } from '../models/MeetingBooking';
import { MeetingWriteLock, Meeting, MeetingIdempotency, MeetingSettings } from '../models/Meetings';

// Response envelope and error codes from the Meetings handover (§17/§18):
//   { success:true,  data, meta:{requestId} }
//   { success:false, error:{code,message,details}, meta:{requestId} }

export class MeetingsError extends Error {
  constructor(public status: number, public code: string, message: string, public details: any = {}, public headers: Record<string, string> = {}) { super(message); }
}
export const E = {
  forbidden: (m = "You don't have permission to do that.") => new MeetingsError(403, 'FORBIDDEN', m),
  notFound: (m = 'This meeting is no longer available.') => new MeetingsError(404, 'MEETING_NOT_FOUND', m),
  invalid: (fields: Record<string, string>, m = 'Some details need fixing before this can be saved.') => new MeetingsError(422, 'INVALID_MEETING_DATA', m, { fields }),
  conflict: (m: string, details: any = {}) => new MeetingsError(409, 'MEETING_CONFLICT', m, details),
  calNotConnected: () => new MeetingsError(409, 'CALENDAR_NOT_CONNECTED', "Google Calendar isn't connected for this host."),
  rate: (sec = 30) => new MeetingsError(429, 'RATE_LIMITED', 'Too many requests. Please wait a moment and try again.', {}, { 'Retry-After': String(sec) }),
};

export interface Result { status?: number; data?: any; meta?: any; raw?: { body: any; headers?: Record<string, string>; contentType?: string } }
export interface Ctx { req: Request; res: Response; requestId: string; q: Record<string, any>; body: Record<string, any>; params: Record<string, string> }

const rid = () => `req_${crypto.randomBytes(6).toString('hex')}`;

function send(res: Response, requestId: string, r: Result) {
  if (r.raw) {
    for (const [k, v] of Object.entries(r.raw.headers || {})) res.setHeader(k, v);
    if (r.raw.contentType) res.type(r.raw.contentType);
    res.status(r.status || 200).send(r.raw.body); return;
  }
  res.status(r.status || 200).json({ success: true, data: r.data ?? null, meta: { requestId, ...(r.meta || {}) } });
}

function errorOut(res: Response, requestId: string, e: any) {
  let err: MeetingsError;
  if (e instanceof MeetingsError) err = e;
  else if (e?.name === 'CastError') err = new MeetingsError(404, 'MEETING_NOT_FOUND', 'That item no longer exists.');
  else if (e?.name === 'ValidationError') err = E.invalid(Object.fromEntries(Object.entries(e.errors || {}).map(([k, v]: any) => [k, v.message])));
  else if (e?.code === 11000) err = new MeetingsError(409, 'MEETING_CONFLICT', 'That conflicts with an existing item.');
  else { console.error('[meetings]', requestId, e); err = new MeetingsError(500, 'INTERNAL_ERROR', 'Something went wrong on our side.'); }
  for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
  const body: any = { success: false, error: { code: err.code, message: err.message, details: err.details }, meta: { requestId } };
  if (err.code === 'RATE_LIMITED') body.error.retryAfterSeconds = Number(err.headers['Retry-After'] || 30);
  res.status(err.status).json(body);
}


async function schedulingWorkspace(c: Ctx) {
  if (c.req.method === 'GET') return null;
  if ((c.req as any).workspaceId) return String((c.req as any).workspaceId);
  if (bookingPagesEnabled() && c.params.organizationSlug) {
    const settings = await MeetingSettings.findOne({ orgSlug: c.params.organizationSlug }).select('workspaceId').lean();
    return settings ? String(settings.workspaceId) : null;
  }
  const t = c.params.token;
  if (t) {
    const tokenField = bookingPagesEnabled() && t.startsWith('bk_') ? 'bookingToken' : 'externalInvitees.inviteTokenHash';
    const m = await Meeting.findOne({ [tokenField]: sha(t) }).select('workspaceId').lean();
    return m ? String(m.workspaceId) : null;
  }
  return null;
}
export async function acquireMeetingWriteLock(key: string) {
  const owner = crypto.randomUUID(), until = Date.now() + 15000;
  while (true) {
    try {
      const row = await MeetingWriteLock.findOneAndUpdate({ _id: key, $or: [{ expiresAt: { $lte: new Date() } }, { owner }] },
        { $set: { owner, expiresAt: new Date(Date.now() + 120000) } }, { upsert: true, returnDocument: 'after' }).lean();
      if (row?.owner === owner) break;
    } catch (e: any) { if (e?.code !== 11000) throw e; }
    if (Date.now() >= until) throw new MeetingsError(503, 'SCHEDULING_BUSY', 'Scheduling is busy. Please retry in a moment.');
    await new Promise(r => setTimeout(r, 80));
  }
  const timer = setInterval(() => { void MeetingWriteLock.updateOne({ _id: key, owner }, { $set: { expiresAt: new Date(Date.now() + 120000) } }).catch(e => console.error('[meetings] lock renewal', e.message)); }, 10000);
  timer.unref();
  return async () => { clearInterval(timer); await MeetingWriteLock.deleteOne({ _id: key, owner }); };
}

/**
 * Wrap a handler so it returns a Result (or throws MeetingsError). With `idempotent`, a repeated
 * Idempotency-Key replays the stored success; the same key with a different body is 409 IDEMPOTENCY_CONFLICT.
 */
export function handle(fn: (c: Ctx) => Promise<Result | void>, opts: { idempotent?: boolean; scopeKey?: (c: Ctx) => string } = {}) {
  return async (req: Request, res: Response, _next?: NextFunction) => {
    const requestId = rid();
    res.setHeader('X-Request-Id', requestId);
    const ctx: Ctx = { req, res, requestId, q: (req.query as any) || {}, body: (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : {}, params: req.params as any };
    let release: (() => Promise<any>) | undefined;
    try {
      const workspace = await schedulingWorkspace(ctx);
      if (workspace) release = await acquireMeetingWriteLock(workspace);
      const clientKey = opts.idempotent ? String(req.headers['idempotency-key'] || '').slice(0, 120) : '';
      let storeKey = '';
      const hash = crypto.createHash('sha256').update(JSON.stringify(ctx.body)).digest('hex');
      if (clientKey) {
        storeKey = `${(req as any).workspaceId || 'public'}|${(req as any).userId || req.ip}|${req.method} ${req.baseUrl}${req.path}|${clientKey}`;
        const hit: any = await MeetingIdempotency.findOne({ key: storeKey }).lean();
        if (hit) {
          if (hit.hash !== hash) throw new MeetingsError(409, 'IDEMPOTENCY_CONFLICT', 'That request was already sent with different details. Please start again.');
          res.setHeader('Idempotent-Replay', 'true');
          res.status(hit.status).json(hit.body); return;
        }
      }
      const r = (await fn(ctx)) || {};
      if (clientKey && !r.raw && (r.status || 200) < 300) {
        const body = { success: true, data: r.data ?? null, meta: { requestId, ...(r.meta || {}) } };
        try { await MeetingIdempotency.create({ key: storeKey, hash, status: r.status || 200, body }); } catch { /* lost a race: fine */ }
      }
      send(res, requestId, r);
    } catch (e) { errorOut(res, requestId, e); }
    finally { if (release) await release().catch(e => console.error('[meetings] lock release', e.message)); }
  };
}

export const oid = (v: any) => (mongoose.isValidObjectId(v) ? new mongoose.Types.ObjectId(String(v)) : null);
export const num = (v: any, d: number) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
export const list = (v: any): string[] => (v == null || v === '' ? [] : Array.isArray(v) ? v.map(String) : String(v).split(',').map(s => s.trim()).filter(Boolean));
export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const token = (n = 24) => crypto.randomBytes(n).toString('base64url');
export const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const tokenSecret = () => process.env.MEETINGS_TOKEN_SECRET || process.env.JWT_SECRET || '';
const mac = (v: string) => crypto.createHmac('sha256', tokenSecret()).update(v).digest('base64url').slice(0, 32);
/** Unguessable public links, re-derivable server-side (so emails can carry them) yet only hashes are stored. */
export const bookingTokenFor = (meetingId: any) => `bk_${mac(`booking:${meetingId}`)}`;
export const inviteTokenFor = (meetingId: any, email: string) => `inv_${mac(`invite:${meetingId}:${String(email).toLowerCase()}`)}`;
