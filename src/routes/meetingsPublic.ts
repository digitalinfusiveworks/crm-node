import * as bookings from '../controllers/meetingBookings';
import { Router, Request, Response, NextFunction } from 'express';
import { bookingPageGate, rescheduleGate } from '../middleware/publicSwitch';
import * as p from '../controllers/meetingsPublic';
import { MeetingsError } from '../utils/meetingsHttp';

// Public (no login) meeting invitation API — mounted at /api/v1/public/meetings (handover §11.5).
// Only safe-to-show data leaves here: never internal calendar details, attendee lists or notes.
const r = Router();

function limit(name: string, max: number, windowMs: number, keyOf: (req: Request) => string = req => req.ip || 'unknown') {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now(), key = `${name}:${keyOf(req)}`, h = hits.get(key);
    if (hits.size > 10000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
    const e = !h || h.reset <= now ? { n: 0, reset: now + windowMs } : h; e.n++; hits.set(key, e);
    if (e.n > max) {
      const sec = Math.ceil((e.reset - now) / 1000); res.setHeader('Retry-After', sec);
      const err = new MeetingsError(429, 'RATE_LIMITED', 'Too many requests. Please wait a moment and try again.');
      res.status(429).json({ success: false, error: { code: err.code, message: err.message, details: {}, retryAfterSeconds: sec }, meta: {} }); return;
    }
    next();
  };
}
const read = limit('read', 240, 60000);
const write = limit('write', 20, 10 * 60000);

r.get('/invites/:token', read, p.getInvite);
r.post('/invites/:token/respond', write, p.respondInvite);
r.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  next();
});
const bookingWrite = limit('booking-write', 20, 10 * 60000);
const page = '/booking-pages/:organizationSlug/:bookingSlug';
r.get(page, read, bookingPageGate, bookings.publicPage);
r.get(page + '/slots', read, bookingPageGate, bookings.publicSlots);
r.post(page + '/holds', bookingWrite, bookingPageGate, bookings.holdSlot);
r.post(page + '/bookings', bookingWrite, bookingPageGate, bookings.book);
r.get('/bookings/:token', read, bookings.booking);
r.post('/bookings/:token/cancel', bookingWrite, bookings.cancelBooking);
r.post('/bookings/:token/reschedule', bookingWrite, rescheduleGate, bookings.rescheduleBooking);
export default r;
