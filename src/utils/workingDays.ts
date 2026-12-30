import { istWeekday, istDateKey } from './istDate';

/**
 * Anything with a `has(dateKey)` — a Set<string> of "YYYY-MM-DD" keys, or the
 * Map<string, {name}> that holidayService returns — so callers can pass
 * whichever they already have.
 */
export type HolidayLookup = { has(dateKey: string): boolean };

/**
 * Count working days between two dates (inclusive). A day is skipped when it is
 * a weekly off (0=Sun … 6=Sat) OR a workspace holiday — so a holiday inside a
 * leave range never costs the employee leave. Used by leave, WFH and payroll.
 *
 * `start`/`end` are IST-midnight instants (see utils/istDate.ts).
 */
export function countWorkingDays(
  start: Date,
  end: Date,
  weeklyOffDays: number[] = [0, 6],
  holidays?: HolidayLookup,
): number {
  const off = new Set(weeklyOffDays);
  let count = 0;
  const cur = new Date(start);
  while (cur <= end) {
    if (!off.has(istWeekday(cur)) && !holidays?.has(istDateKey(cur))) count++;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return count;
}

/** The IST calendar-day keys (YYYY-MM-DD) counted by countWorkingDays for the same arguments. */
export function workingDateKeys(
  start: Date,
  end: Date,
  weeklyOffDays: number[],
  holidays?: HolidayLookup,
): string[] {
  const off = new Set(weeklyOffDays);
  const keys: string[] = [];
  const cur = new Date(start);
  while (cur <= end) {
    const key = istDateKey(cur);
    if (!off.has(istWeekday(cur)) && !holidays?.has(key)) keys.push(key);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return keys;
}
