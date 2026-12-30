import { fromZonedTime, formatInTimeZone } from 'date-fns-tz';

export const MIN = 60000;
export const DAY = 86400000;

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** "YYYY-MM-DD" of an instant in a zone. */
export function dateKeyOf(d: Date, tz: string): string { return formatInTimeZone(d, tz, 'yyyy-MM-dd'); }

export function addDaysToKey(key: string, n: number): string {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
/** ISO weekday 1 (Mon) … 7 (Sun) of a calendar date. */
export function isoDayOfKey(key: string): number {
  const [y, m, d] = key.split('-').map(Number);
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return w === 0 ? 7 : w;
}

/**
 * Wall-clock time in a zone -> UTC instant. Returns null for a time that does not exist
 * (spring-forward gap). For a repeated time (fall-back) the first occurrence is used.
 */
export function zonedToUtc(key: string, hhmm: string, tz: string): Date | null {
  const d = fromZonedTime(`${key}T${hhmm}:00`, tz);
  if (Number.isNaN(d.getTime())) return null;
  if (formatInTimeZone(d, tz, 'yyyy-MM-dd HH:mm') !== `${key} ${hhmm}`) return null; // gap
  return d;
}

/** UTC bounds of a whole local day (handles 23/25-hour days). */
export function dayBounds(key: string, tz: string): { start: Date; end: Date } {
  return { start: fromZonedTime(`${key}T00:00:00`, tz), end: fromZonedTime(`${addDaysToKey(key, 1)}T00:00:00`, tz) };
}

