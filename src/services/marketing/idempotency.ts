import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import MarketingIdempotency from '../../models/MarketingIdempotency';
import { MarketingError, errorBody, sendError } from './errors';

/**
 * Idempotency-Key handling for externally visible actions (handover §6.1).
 *
 *   first request   → reserved ('in_progress'), runs, its answer is stored
 *   same key again  → the stored answer is REPLAYED (header Idempotent-Replay: true); nothing runs twice
 *   same key, body differs → 422 IDEMPOTENCY_KEY_REUSED
 *   same key while the first is still running → 409 ACTION_ALREADY_QUEUED
 *   first request ended 5xx → the reservation is released so the client may retry
 *
 * `required: true` makes the header mandatory — used for actions that message real
 * people or publish publicly.
 */
const KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

export function idempotent(required = false) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const raw = req.headers['idempotency-key'];
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (!key) {
      if (required) { sendError(res, new MarketingError('VALIDATION_ERROR', 'This action needs an Idempotency-Key header so a retry cannot repeat it.', { field: 'Idempotency-Key' }), '[marketing/idem]'); return; }
      next(); return;
    }
    if (!KEY_RE.test(key)) { sendError(res, new MarketingError('VALIDATION_ERROR', 'Idempotency-Key must be 8–128 letters, digits or _ . : -', { field: 'Idempotency-Key' }), '[marketing/idem]'); return; }

    const workspaceId = (req as any).workspaceId;
    const route = `${req.method} ${req.originalUrl.split('?')[0]}`;
    const requestHash = crypto.createHash('sha256').update(JSON.stringify(req.body ?? {})).digest('hex');

    try {
      await MarketingIdempotency.create({ workspaceId, key, route, requestHash, state: 'in_progress' });
    } catch (err: any) {
      if (err?.code !== 11000) { sendError(res, err, '[marketing/idem]'); return; }
      const existing = await MarketingIdempotency.findOne({ workspaceId, route, key }).lean();
      const rid = (req as any).requestId;
      if (!existing) { next(); return; } // expired between the two calls — treat as new
      if (existing.requestHash !== requestHash) {
        res.status(422).json(errorBody(new MarketingError('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request.'), rid)); return;
      }
      if (existing.state === 'completed') {
        res.setHeader('Idempotent-Replay', 'true');
        res.status(existing.responseStatus ?? 200).json(existing.responseBody); return;
      }
      res.status(409).json(errorBody(new MarketingError('ACTION_ALREADY_QUEUED', 'This action is already being processed.'), rid)); return;
    }

    const json = res.json.bind(res);
    res.json = ((body: any) => {
      const status = res.statusCode;
      const settle = status >= 500
        ? MarketingIdempotency.deleteOne({ workspaceId, route, key }) // a server error must not pin the key: the client may retry
        : MarketingIdempotency.updateOne({ workspaceId, route, key }, { $set: { state: 'completed', responseStatus: status, responseBody: body } });
      // The ledger is updated BEFORE the client hears the answer. Otherwise a client that retries the instant it sees a
      // 5xx (or replays after a 2xx) can race the write and get a spurious 409 / miss the stored replay.
      settle.then(() => json(body), (e) => { console.error('[marketing/idem] could not store result', e?.message); json(body); });
      return res;
    }) as any;
    next();
  };
}
