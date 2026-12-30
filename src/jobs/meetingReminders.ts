import { isSwitchedOff } from '../services/workspaceSwitch';
import { BookingHold, BookingPage, bookingPagesEnabled } from '../models/MeetingBooking';
import { jobsEnabled } from '../config/jobs';
import {runGoogleCalendarSync} from '../services/meetingsImport';
import cron from 'node-cron';
import { Meeting, OPEN_STATUSES } from '../models/Meetings';
import { notifyMeeting } from '../services/meetingsNotify';
import { retrySyncJobs } from '../services/meetingsGoogle';

let running = false;
export function reminderIsDue(startAt: Date, minutesBefore: number, now: Date, graceMs = 5 * 60000) {
  const dueAt = +startAt - minutesBefore * 60000;
  return dueAt <= +now && (minutesBefore !== 0 || +now - +startAt <= graceMs);
}
/** Sends each due reminder once (each channel/offset is claimed atomically and marked sent after queuing; a reschedule clears it). */
export async function runMeetingReminders(now = new Date()) {
  if (running) return 0; running = true; let sent = 0;
  try {
    const horizon = new Date(+now + 31 * 86400000);
    const grace = new Date(+now - 5 * 60000);
    const cur = Meeting.find({ status: { $in: OPEN_STATUSES }, startAt: { $gte: grace, $lt: horizon }, 'reminders.0': { $exists: true } }).select('workspaceId startAt reminders version').cursor();
    for await (const m of cur as any) {
      if (await isSwitchedOff(m.workspaceId, 'meetings.meetings')) continue;
      for (const r of m.reminders || []) {
        if (r.sentAt || !reminderIsDue(m.startAt, r.minutesBefore, now)) continue;
        const match = { minutesBefore: r.minutesBefore, channel: r.channel, sentAt: { $exists: false }, $or: [{ claimedAt: { $exists: false } }, { claimedAt: { $lt: new Date(+now - 120000) } }] };
        const claim = await Meeting.updateOne({ _id: m._id, startAt: m.startAt, status: { $in: OPEN_STATUSES }, reminders: { $elemMatch: match } }, { $set: { 'reminders.$.claimedAt': now } });
        if (claim.modifiedCount) {
          try {
            await notifyMeeting('meeting_reminder', m._id, null, { reminderMinutes: r.minutesBefore, reminderChannel: r.channel });
            await Meeting.updateOne({ _id: m._id, startAt: m.startAt, reminders: { $elemMatch: { minutesBefore: r.minutesBefore, channel: r.channel, claimedAt: now } } }, { $set: { 'reminders.$.sentAt': now }, $unset: { 'reminders.$.claimedAt': '' } });
            sent++;
          } catch {
            await Meeting.updateOne({ _id: m._id, reminders: { $elemMatch: { minutesBefore: r.minutesBefore, channel: r.channel, claimedAt: now } } }, { $unset: { 'reminders.$.claimedAt': '' } });
          }
        }
      }
    }
  } catch (e) { console.error('[meetings reminders]', e); } finally { running = false; }
  return sent;
}
export async function initializeMeetings() {
  if (bookingPagesEnabled()) await Promise.all([BookingPage.createIndexes(), BookingHold.createIndexes()]);
  const { Meeting: M, MeetingType, AvailabilityProfile, CalendarConnection, MeetingActivity, MeetingNote, MeetingSettings, CalendarSyncJob, MeetingWriteLock, MeetingIdempotency } = await import('../models/Meetings');
  await Promise.all([M, MeetingType, AvailabilityProfile, CalendarConnection, MeetingActivity, MeetingNote, MeetingSettings, CalendarSyncJob, MeetingWriteLock, MeetingIdempotency].map(x => x.createIndexes().catch(e => console.error('[meetings] index', e?.message))));
  if (jobsEnabled()) {
    cron.schedule('* * * * *', () => { void runMeetingReminders();void runGoogleCalendarSync().catch(()=>console.warn('[meetings/google] Automatic refresh deferred.')); });
    cron.schedule('* * * * *', () => { void retrySyncJobs().catch(e => console.error('[meetings sync retry]', e)); });
  }
}