import { fromZonedTime } from 'date-fns-tz';
import { problem } from '../services/performanceScoring';

/** Calendar boundaries in the cycle timezone, including DST and the last millisecond. */
export function performanceDate(value: unknown, timezone: string, boundary: 'start' | 'end' = 'end'): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) problem('Choose a date in YYYY-MM-DD format.');
  const day = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== value) problem('Choose a valid calendar date.');
  try {
    new Intl.DateTimeFormat('en', {timeZone: timezone});
    if (boundary === 'start') return fromZonedTime(value + 'T00:00:00', timezone);
    day.setUTCDate(day.getUTCDate() + 1);
    return new Date(+fromZonedTime(day.toISOString().slice(0, 10) + 'T00:00:00', timezone) - 1);
  } catch { return problem('Choose a valid cycle timezone.'); }
}
