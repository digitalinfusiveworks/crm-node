/**
 * Shared IST (Asia/Kolkata) date helpers — single source of truth for all
 * "what calendar day is this" logic (attendance bucketing, leave day counts,
 * cron scheduling boundaries).
 *
 * Everything stays stored as a plain UTC instant (Mongo/JS Date default) —
 * these helpers only decide WHICH IST calendar day a given instant belongs
 * to, and never rely on the server process's local timezone.
 *
 * Do not reimplement any of this inline elsewhere. If it's a per-workspace
 * timezone instead of fixed IST, only this file should need to change
 * (see the "Timezone Architecture Design" project note for that plan).
 */

const IST_TIME_ZONE = 'Asia/Kolkata';
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const dateKeyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** "YYYY-MM-DD" calendar date for `d`, in IST. */
export function istDateKey(d: Date = new Date()): string {
  return dateKeyFormatter.format(d);
}

/** { year, month (0-11), day } for `d`, in IST. */
function istParts(d: Date): { year: number; month: number; day: number } {
  const [year, month, day] = istDateKey(d).split('-').map(Number);
  return { year, month: month - 1, day };
}

/** UTC instant for 00:00:00.000 IST on the given Y / M(0-11) / D. */
export function istDayStart(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month, day, 0, 0, 0, 0) - IST_OFFSET_MS);
}

/** Start of the IST calendar day containing `d` (defaults to now), as a UTC instant. */
export function startOfISTDay(d: Date = new Date()): Date {
  const { year, month, day } = istParts(d);
  return istDayStart(year, month, day);
}

/** End of the IST calendar day containing `d` — 23:59:59.999 IST, as a UTC instant. */
export function endOfISTDay(d: Date = new Date()): Date {
  return new Date(startOfISTDay(d).getTime() + 24 * 60 * 60 * 1000 - 1);
}

/** Today's IST calendar day, as a UTC instant start-of-day. */
export function todayISTDate(): Date {
  return startOfISTDay(new Date());
}

/** Weekday of `d` in IST: 0 = Sunday … 6 = Saturday (same convention as Date#getDay()). */
export function istWeekday(d: Date = new Date()): number {
  const { year, month, day } = istParts(d);
  return new Date(Date.UTC(year, month, day)).getUTCDay();
}

/** { year, month (0-11) } of `d`, in IST — for month/year bucketing (accrual, balances, reports). */
export function istYearMonth(d: Date = new Date()): { year: number; month: number } {
  const { year, month } = istParts(d);
  return { year, month };
}

/** Minutes since IST midnight for `d` (0–1439) — for shift start-time comparisons. */
export function istMinutesSinceMidnight(d: Date = new Date()): number {
  return Math.floor((d.getTime() - startOfISTDay(d).getTime()) / 60000);
}

/** UTC instant for `HH:mm` IST wall-clock time on the given Y / M(0-11) / D. */
export function istDateTime(year: number, month: number, day: number, hour: number, minute: number): Date {
  return new Date(Date.UTC(year, month, day, hour, minute, 0, 0) - IST_OFFSET_MS);
}

/** UTC instant for `HH:mm` IST wall-clock time on a "YYYY-MM-DD" IST calendar day. */
export function istDateTimeFromKey(dateKey: string, timeStr: string): Date {
  const [year, month, day] = dateKey.split('-').map(Number);
  const [hour, minute] = timeStr.split(':').map(Number);
  return istDateTime(year, month - 1, day, hour, minute);
}

/** "HH:mm" IST wall-clock time for `d`. */
export function istTimeString(d: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const hh = parts.find(p => p.type === 'hour')?.value ?? '00';
  const mm = parts.find(p => p.type === 'minute')?.value ?? '00';
  return `${hh}:${mm}`;
}

/**
 * [from, to] UTC-instant range spanning a full IST calendar month.
 * `monthStr` is "YYYY-MM"; defaults to the current IST month.
 */
/** Calendar arithmetic on a YYYY-MM-DD key (a calendar day — no time zone involved). */
export function addDaysToDateKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The Monday of the week containing a YYYY-MM-DD key — weeks run Monday to Sunday. */
export function weekStartOfDateKey(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
  return addDaysToDateKey(dateKey, -((dow + 6) % 7));
}

/**
 * A calendar day as date-only fields store it (UTC midnight), so a quick-add
 * "tomorrow" is the same kind of value as a date picked in the UI.
 */
export function dateOnlyFromKey(dateKey: string): Date {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

const dateTimeParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

/** Zero-padded IST calendar and clock parts of an instant, whatever the server's own time zone. */
export function istDateTimeParts(d: Date): { year: string; month: string; day: string; hour: string; minute: string } {
  const parts = dateTimeParts.formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  // Some runtimes render midnight as "24" with hour12:false.
  const hour = get('hour') === '24' ? '00' : get('hour');
  return { year: get('year'), month: get('month'), day: get('day'), hour, minute: get('minute') };
}

export function istMonthRange(monthStr?: string): { from: Date; to: Date } {
  const { year, month } = monthStr
    ? { year: Number(monthStr.slice(0, 4)), month: Number(monthStr.slice(5, 7)) - 1 }
    : istYearMonth(new Date());

  const from = istDayStart(year, month, 1);
  const to = new Date(istDayStart(year, month + 1, 1).getTime() - 1);
  return { from, to };
}