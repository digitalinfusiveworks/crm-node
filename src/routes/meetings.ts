import * as bookings from '../controllers/meetingBookings';
import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth } from '../middleware/auth';
import * as m from '../controllers/meetings';
import * as s from '../controllers/meetingsSetup';
import { MeetingsError } from '../utils/meetingsHttp';

// Authenticated Meetings API — mounted at /api/v1/meetings (handover §11).
// Access is enforced per endpoint inside the controllers from the 17 `meetings.*` permission keys
// (owner and Admin-access roles hold all of them), so there is no coarse route-level permission here.
const r = Router();

// Google redirects the browser here — it cannot carry a bearer token. Trust is the signed, expiring `state`.
r.get('/integrations/google/callback', s.googleCallback);

r.use(requireAuth);
const hits = new Map<string, { n: number; reset: number }>();
r.use((req: Request, res: Response, next: NextFunction) => {
  const now = Date.now(), key = `${(req as any).workspaceId}:${(req as any).userId}`, h = hits.get(key);
  if (hits.size > 10000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  const e = !h || h.reset <= now ? { n: 0, reset: now + 60000 } : h; e.n++; hits.set(key, e);
  if (e.n > 300) {
    res.setHeader('Retry-After', Math.ceil((e.reset - now) / 1000));
    const err = new MeetingsError(429, 'RATE_LIMITED', 'Too many requests. Please wait a moment and try again.');
    res.status(429).json({ success: false, error: { code: err.code, message: err.message, details: {}, retryAfterSeconds: Math.ceil((e.reset - now) / 1000) }, meta: {} }); return;
  }
  next();
});

r.get('/', m.listMeetings);
r.post('/', m.createMeeting);

r.get('/availability/check', m.checkAvailability);
r.get('/availability/slots', s.hostSlots);
r.get('/availability/profiles', s.listProfiles);
r.post('/availability/overrides', s.addOverride);
r.delete('/availability/overrides/:id', s.removeOverride);
r.get('/availability/:userId', s.getAvailability);
r.get('/availability', s.getAvailability);
r.put('/availability', s.putAvailability);

r.get('/types', s.listTypes);
r.post('/types', s.createType);
r.get('/types/:id', s.getType);
r.patch('/types/:id', s.updateType);
r.delete('/types/:id', s.deleteType);


r.get('/integrations/org', s.orgIntegrations);
r.get('/integrations/google/connect', s.connectGoogle);
r.get('/integrations/google/calendars', s.googleCalendars);
r.patch('/integrations/google/calendar', s.selectCalendar);
r.post('/integrations/google/disconnect', s.disconnectGoogle);
r.post('/integrations/google/sync', s.syncGoogle);
r.get('/integrations', s.myIntegrations);

r.get('/dashboard/summary', m.dashboardSummary);
r.get('/dashboard/upcoming', m.dashboardUpcoming);
r.get('/reports/overview', m.reportOverview);
r.get('/reports/by-host', m.reportByHost);
r.get('/reports/by-status', m.reportByStatus);
r.get('/reports/export', m.reportExport);

r.get('/meta', m.meta);
r.get('/people', m.people);
r.get('/settings/personal', s.getPersonalSettings);
r.put('/settings/personal', s.putPersonalSettings);
r.get('/settings/notifications', m.getNotificationPrefs);
r.put('/settings/notifications', m.putNotificationPrefs);
r.get('/settings', m.getSettingsH);
r.put('/settings', m.putSettings);
r.get('/participants', m.participants);

r.get('/booking-pages', bookings.listPages);
r.post('/booking-pages', bookings.createPage);
r.get('/booking-pages/:pageId', bookings.getPage);
r.patch('/booking-pages/:pageId', bookings.updatePage);
r.post('/booking-pages/:pageId/publish', bookings.pageStatus('published'));
r.post('/booking-pages/:pageId/unpublish', bookings.pageStatus('draft'));
r.delete('/booking-pages/:pageId', bookings.pageStatus('archived'));

r.get('/:id', m.getMeeting);
r.patch('/:id', m.updateMeeting);
r.post('/:id/reschedule', m.rescheduleMeeting);
r.post('/:id/cancel', m.cancelMeeting);
r.post('/:id/complete', m.completeMeeting);
r.post('/:id/no-show', m.noShowMeeting);
r.post('/:id/calendar/retry', m.retryCalendar);
r.post('/:id/calendar/use-google',m.acceptGoogleVersion);
r.get('/:id/activities', m.listActivities);
r.get('/:id/notes', m.listNotes);
r.post('/:id/notes', m.addNote);
r.patch('/:id/notes/:noteId', m.updateNote);
r.delete('/:id/notes/:noteId', m.deleteNote);
export default r;
