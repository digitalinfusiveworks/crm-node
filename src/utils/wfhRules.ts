/**
 * Pure rules for Work From Home requests — no DB, no Express — so controllers
 * and unit tests share one implementation.
 */

export type WfhHalfDayPeriod = 'morning' | 'afternoon';
export const WFH_HALF_DAY_PERIODS: readonly WfhHalfDayPeriod[] = ['morning', 'afternoon'];

/** The part of a WFH request that matters for overlap / labelling. */
export interface WfhSlot {
  startDate:      Date;
  endDate:        Date;
  isHalfDay?:     boolean | null;
  halfDayPeriod?: WfhHalfDayPeriod | null;
}

/**
 * The monthly WFH allowance that applies to one person: their own override when an admin set one, otherwise the
 * workspace default. (Stored as `maxDaysPerRequest` / `wfhMaxDaysPerRequest` — the names date from when this was a
 * per-request cap; the value is now "WFH days per calendar month".)
 */
export function effectiveWfhLimit(
  memberOverride: number | null | undefined,
  workspaceDefault: number,
): { limit: number; isCustom: boolean } {
  if (typeof memberOverride === 'number' && Number.isFinite(memberOverride) && memberOverride >= 1) {
    return { limit: memberOverride, isCustom: true };
  }
  return { limit: workspaceDefault, isCustom: false };
}

/** An admin-entered per-person allowance: a whole number of days, 1–365 (or null = back to default). */
export function validateWfhLimitInput(value: unknown): { ok: true; value: number | null } | { ok: false; message: string } {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 365) {
    return { ok: false, message: 'maxDaysPerRequest must be a whole number between 1 and 365 (or null to use the workspace default)' };
  }
  return { ok: true, value };
}

/**
 * Do two WFH requests clash? Date ranges must overlap, and then:
 *  - a full-day request clashes with anything on those days;
 *  - two half-day requests clash only when they are for the SAME half
 *    (a morning and an afternoon request on one day can coexist).
 */
export function wfhRequestsConflict(a: WfhSlot, b: WfhSlot): boolean {
  const overlap = a.startDate.getTime() <= b.endDate.getTime() && a.endDate.getTime() >= b.startDate.getTime();
  if (!overlap) return false;
  if (a.isHalfDay && b.isHalfDay) return a.halfDayPeriod === b.halfDayPeriod;
  return true;
}

/** "half-day (morning)" / "3 day(s)" — used in notification copy. */
export function wfhDurationLabel(totalDays: number, isHalfDay?: boolean | null, period?: string | null): string {
  if (isHalfDay) return period ? `half-day (${period})` : 'half-day';
  return `${totalDays} day(s)`;
}

/**
 * How many hours a person owes on a day they have approved WFH.
 *  - no WFH, or any whole-day WFH, or BOTH halves covered → the full day (minimumPresentHours);
 *  - exactly ONE half-day (morning or afternoon) → only half a day: minimumHalfDayHours
 *    (workspace setting, always below minimumPresentHours — see updateAttendanceSettings).
 * `slots` are the person's APPROVED requests that cover that date.
 */
export function wfhRequiredHours(
  slots: Array<Pick<WfhSlot, 'isHalfDay' | 'halfDayPeriod'>>,
  thresholds: { minimumPresentHours: number; minimumHalfDayHours: number },
): { requiredHours: number; halfDayOnly: boolean } {
  const full = { requiredHours: thresholds.minimumPresentHours, halfDayOnly: false };
  if (slots.length === 0 || slots.some((s) => !s.isHalfDay)) return full;

  const periods = new Set(slots.map((s) => s.halfDayPeriod));
  if (periods.has('morning') && periods.has('afternoon')) return full; // both halves = a whole WFH day

  const half = thresholds.minimumHalfDayHours;
  if (!(half > 0) || half >= thresholds.minimumPresentHours) return full; // misconfigured: stay strict
  return { requiredHours: half, halfDayOnly: true };
}


// ─── Monthly allowance ────────────────────────────────────────────────────────
// A person may use up to N WFH days per calendar month (N = workspace default or their own override). Pending and
// approved self-requests count (a half-day = 0.5); rejected / cancelled ones don't; days an admin ASSIGNS don't.

/** Working-day keys ("YYYY-MM-DD") → how many WFH days fall in each month ("YYYY-MM"); `perDay` is 0.5 for a half-day. */
export function wfhDaysByMonth(dayKeys: string[], perDay = 1): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of dayKeys) {
    const month = key.slice(0, 7);
    out[month] = (out[month] ?? 0) + perDay;
  }
  return out;
}

export type WfhAllowanceCheck =
  | { ok: true }
  | { ok: false; month: string; used: number; requested: number; limit: number; remaining: number };

/** First month in which `used + requested` goes over `limit`, or ok. Months are checked in calendar order. */
export function checkWfhMonthlyAllowance(
  limit: number,
  used: Record<string, number>,
  requested: Record<string, number>,
): WfhAllowanceCheck {
  for (const month of Object.keys(requested).sort()) {
    const already = used[month] ?? 0;
    const want = requested[month];
    if (already + want > limit) {
      return { ok: false, month, used: already, requested: want, limit, remaining: Math.max(0, limit - already) };
    }
  }
  return { ok: true };
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "2026-11" → "November 2026". */
export function wfhMonthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${MONTH_NAMES[(m || 1) - 1] ?? month} ${y}`;
}

const dayWord = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

/** What the person is told when a request would exceed their monthly allowance. */
export function wfhAllowanceMessage(b: Extract<WfhAllowanceCheck, { ok: false }>, isCustom: boolean): string {
  const label = wfhMonthLabel(b.month);
  const who = isCustom ? ' (limit set by your admin)' : '';
  if (b.used === 0) {
    return `This request needs ${dayWord(b.requested)} of WFH in ${label}, but your limit is ${dayWord(b.limit)} per month${who}`;
  }
  return `You have ${dayWord(b.remaining)} of WFH left in ${label} (${b.used} of ${b.limit} already used or pending), but this request needs ${b.requested}${who}`;
}
