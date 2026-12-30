import { fromZonedTime, toZonedTime } from 'date-fns-tz';

export interface ScheduleShape {
  frequency: 'weekly' | 'monthly' | 'custom';
  dayOfWeek: number;
  dayOfMonth: number;
  intervalDays: number;
  hour: number;
  timezone: string;
}

export function isValidTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** The wall-clock time `hour:00` on the calendar day of `base` (a "zoned" date), as a real instant. */
function atHour(baseZoned: Date, dayOffset: number, hour: number, tz: string): Date {
  const local = new Date(baseZoned.getFullYear(), baseZoned.getMonth(), baseZoned.getDate() + dayOffset, hour, 0, 0, 0);
  return fromZonedTime(local, tz);
}

/**
 * When a schedule should next run, strictly after `from`, at `hour:00` in the schedule's own timezone
 * (so "Monday 02:00 Asia/Kolkata" stays at 02:00 across daylight-saving changes elsewhere).
 */
export function computeNextRun(s: ScheduleShape, from: Date): Date {
  const tz = isValidTimezone(s.timezone) ? s.timezone : 'UTC';
  const zoned = toZonedTime(from, tz);
  const hour = Math.min(23, Math.max(0, Math.floor(s.hour)));

  if (s.frequency === 'weekly') {
    for (let i = 0; i <= 7; i++) {
      const candidate = atHour(zoned, i, hour, tz);
      const wd = toZonedTime(candidate, tz).getDay();
      if (wd === s.dayOfWeek && candidate.getTime() > from.getTime()) return candidate;
    }
  }
  if (s.frequency === 'monthly') {
    const day = Math.min(28, Math.max(1, Math.floor(s.dayOfMonth)));
    for (let m = 0; m <= 2; m++) {
      const local = new Date(zoned.getFullYear(), zoned.getMonth() + m, day, hour, 0, 0, 0);
      const candidate = fromZonedTime(local, tz);
      if (candidate.getTime() > from.getTime()) return candidate;
    }
  }
  // custom: every N days
  const n = Math.max(1, Math.floor(s.intervalDays || 7));
  let candidate = atHour(zoned, n, hour, tz);
  if (candidate.getTime() <= from.getTime()) candidate = atHour(zoned, n + 1, hour, tz);
  return candidate;
}

/** Validate and normalise an API payload for a schedule. */
export function sanitizeSchedule(input: any, partial = false): { value: Record<string, any> } | { error: string } {
  const v: Record<string, any> = {};
  const has = (k: string) => input && Object.prototype.hasOwnProperty.call(input, k);
  const int = (x: unknown, min: number, max: number) => { const n = Math.floor(Number(x)); return Number.isFinite(n) && n >= min && n <= max ? n : null; };

  if (!partial || has('name')) {
    const name = String(input?.name || '').trim();
    if (!name) return { error: 'Give the schedule a name.' };
    v.name = name.slice(0, 120);
  }
  if (!partial || has('frequency')) {
    if (!['weekly', 'monthly', 'custom'].includes(input?.frequency)) return { error: 'Frequency must be weekly, monthly or custom.' };
    v.frequency = input.frequency;
  }
  if (has('dayOfWeek')) { const n = int(input.dayOfWeek, 0, 6); if (n === null) return { error: 'Day of week must be 0 (Sunday) to 6 (Saturday).' }; v.dayOfWeek = n; }
  if (has('dayOfMonth')) { const n = int(input.dayOfMonth, 1, 28); if (n === null) return { error: 'Day of month must be between 1 and 28.' }; v.dayOfMonth = n; }
  if (has('intervalDays')) { const n = int(input.intervalDays, 1, 365); if (n === null) return { error: 'Interval must be between 1 and 365 days.' }; v.intervalDays = n; }
  if (has('hour')) { const n = int(input.hour, 0, 23); if (n === null) return { error: 'Hour must be between 0 and 23.' }; v.hour = n; }
  if (has('timezone')) { if (!isValidTimezone(String(input.timezone))) return { error: 'Unknown timezone.' }; v.timezone = String(input.timezone); }
  if (has('mode')) { if (!['html', 'rendered'].includes(input.mode)) return { error: 'Mode must be html or rendered.' }; v.mode = input.mode; }
  if (has('isEnabled')) v.isEnabled = !!input.isEnabled;
  if (!partial || has('scope')) {
    if (!['all', 'category', 'pages'].includes(input?.scope)) return { error: 'Scope must be all, category or pages.' };
    v.scope = input.scope;
    if (input.scope === 'category') { const c = String(input.category || '').trim(); if (!c) return { error: 'Choose a category.' }; v.category = c; }
    if (input.scope === 'pages') {
      const ids = Array.isArray(input.pageIds) ? input.pageIds.filter((x: unknown) => typeof x === 'string' && /^[a-f\d]{24}$/i.test(x)) : [];
      if (!ids.length) return { error: 'Choose at least one page.' };
      v.pageIds = ids.slice(0, 500);
    }
  }
  return { value: v };
}
