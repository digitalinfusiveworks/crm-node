import { randomUUID } from 'crypto';
import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import { recordHttpError, runWithRequestContext } from '../services/errorLogService';

/**
 * Mount FIRST in app.ts. Writes one ErrorLog row for every response with
 * status >= 500, whichever code path produced it (inline res.status(500),
 * thrown error, next(err), proxy-style 502/503...).
 */
export function captureServerErrors(req: Request, res: Response, next: NextFunction): void {
  const started = Date.now();
  const incoming = req.headers['x-request-id'];
  const requestId = (typeof incoming === 'string' && incoming.slice(0, 100)) || randomUUID();
  res.setHeader('X-Request-Id', requestId);

  const ctx: { error?: unknown } = {};
  let responseBody: unknown;
  const originalJson = res.json.bind(res);
  res.json = ((body?: any) => {
    responseBody = body;
    return originalJson(body);
  }) as Response['json'];

  res.once('finish', () => {
    if (res.statusCode < 500) return;
    void recordHttpError({
      req, res, requestId,
      durationMs: Date.now() - started,
      error: res.locals.error ?? ctx.error,
      responseBody,
    });
  });

  runWithRequestContext(ctx, next);
}

/**
 * Mount LAST in app.ts (after every route). Express 5 forwards rejected async
 * handlers here too. Replaces Express's default handler, which would answer
 * 500 + stack trace in dev.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  // CORS rejection (see corsOptions in app.ts) is the client's problem, not an anomaly.
  if (err?.message === 'Not allowed by CORS') {
    res.status(403).json({ message: 'Not allowed by CORS' });
    return;
  }

  // body-parser etc. set err.status (400 bad JSON, 413 too large, ...).
  const status = Number(err?.status ?? err?.statusCode);
  if (status >= 400 && status < 500) {
    res.status(status).json({ message: err.expose === false ? 'Bad request' : err.message });
    return;
  }

  res.locals.error = err; // picked up by the finish hook above
  console.error(`[unhandled] ${req.method} ${req.originalUrl}`, err);
  res.status(status >= 500 ? status : 500).json({
    message: 'Internal server error',
    requestId: res.getHeader('X-Request-Id'),
  });
};
