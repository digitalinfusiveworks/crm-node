import { Response } from 'express';

/**
 * Central error responder. Mongoose validation/cast/duplicate-key errors get
 * translated into a meaningful 400 with the actual reason (e.g. "status must
 * be one of: Hot, Warm, Qualified, Cold") instead of every failure collapsing
 * into a generic 500 "Server error" that hides what actually went wrong.
 *
 * Usage in a controller catch block:
 *   } catch (err: any) {
 *     sendErrorResponse(res, err, '[leads/create]');
 *   }
 */
export function sendErrorResponse(res: Response, err: any, logTag: string): void {
  console.error(logTag, err);

  // Mongoose schema validation failure (required field, enum mismatch, etc.)
  if (err?.name === 'ValidationError') {
    const details = Object.values(err.errors ?? {}).map((e: any) => e.message);
    res.status(400).json({
      message: details.length ? details.join('; ') : 'Validation failed',
      errors: details,
    });
    return;
  }

  // Malformed ObjectId or wrong type passed to a cast (e.g. bad :id param)
  if (err?.name === 'CastError') {
    res.status(400).json({
      message: `Invalid value for "${err.path}": ${err.value}`,
    });
    return;
  }

  // Duplicate key (unique index violation)
  if (err?.code === 11000) {
    const field = Object.keys(err.keyPattern ?? err.keyValue ?? {})[0] || 'field';
    res.status(409).json({
      message: `A record with that ${field} already exists`,
    });
    return;
  }

  res.status(500).json({ message: 'Server error' });
}
