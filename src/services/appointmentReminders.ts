// Pure timing rules for appointment reminder emails (no database, no email).
// Kept separate from the job so the rules are unit-testable.
//
// Two reminders per booking, in the appointment form's own timezone:
//   morning — 08:00 on the day of the appointment
//   oneHour — exactly 60 minutes before the slot starts
//
// A reminder is dropped (never sent late/stale) when:
//   - its send time was already in the past when the slot was booked
//     (booked at 10:00 for 17:00 → no 8 AM reminder; booked 16:30 for 17:00 → no 1-hour reminder)
//   - the morning one would land within an hour of the slot, where the
//     1-hour reminder already covers it (e.g. an 8:30 AM appointment)
import { fromZonedTime, toZonedTime } from 'date-fns-tz';

export const MORNING_HOUR = 8; // 08:00 local time of the form's timezone
export const ONE_HOUR_MS = 60 * 60 * 1000;

export interface ReminderTimes {
  morning: Date | null;
  oneHour: Date | null;
}

function safeZone(tz: string | undefined): string {
  const zone = tz || 'Asia/Kolkata';
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return zone; } catch { return 'Asia/Kolkata'; }
}

/** Instant of 08:00 local time on the calendar day `startAt` falls on in `tz`. */
export function morningOfDay(startAt: Date, tz: string): Date {
  const zone = safeZone(tz);
  const local = toZonedTime(startAt, zone); // wall-clock fields = time in `zone`
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`;
  return fromZonedTime(`${day}T${pad(MORNING_HOUR)}:00:00`, zone);
}

export function computeReminderTimes(startAt: Date, tz: string | undefined, bookedAt: Date): ReminderTimes {
  const start = new Date(startAt);
  const oneHourAt = new Date(start.getTime() - ONE_HOUR_MS);
  let morningAt: Date | null = morningOfDay(start, safeZone(tz));

  if (morningAt.getTime() >= oneHourAt.getTime()) morningAt = null;           // too close to the 1-hour one
  if (morningAt && morningAt.getTime() <= bookedAt.getTime()) morningAt = null; // already past when booked
  const oneHour = oneHourAt.getTime() <= bookedAt.getTime() ? null : oneHourAt;  // already past when booked

  return { morning: morningAt, oneHour };
}

/**
 * Which reminders should go out right now? A reminder is due once its time has
 * passed, and stays due (catch-up after downtime) until it stops being useful:
 * the morning one until the 1-hour mark, the 1-hour one until the slot starts.
 */
export function dueReminders(startAt: Date, tz: string | undefined, bookedAt: Date, now: Date): Array<'morning' | 'oneHour'> {
  const start = new Date(startAt).getTime();
  const t = computeReminderTimes(startAt, tz, bookedAt);
  const out: Array<'morning' | 'oneHour'> = [];
  if (t.morning && now >= t.morning && now.getTime() < start - ONE_HOUR_MS) out.push('morning');
  if (t.oneHour && now >= t.oneHour && now.getTime() < start) out.push('oneHour');
  return out;
}

/** Human-readable slot strings in the form's timezone, e.g. { date: 'Friday, 6 November 2026', time: '5:00 pm – 5:30 pm', start: '5:00 pm' }. */
export function formatSlot(startAt: Date, endAt: Date, tz: string | undefined): { date: string; time: string; start: string; tz: string } {
  const zone = safeZone(tz);
  const f = (d: Date, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-IN', { timeZone: zone, ...o }).format(d);
  const t = (d: Date) => f(d, { hour: 'numeric', minute: '2-digit' });
  return {
    date: f(new Date(startAt), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
    time: `${t(new Date(startAt))} – ${t(new Date(endAt))}`,
    start: t(new Date(startAt)),
    tz: zone,
  };
}
