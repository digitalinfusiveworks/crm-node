import { addDaysToDateKey } from '../utils/istDate';

/**
 * Turns one employee's attendance, approved leave and earned-leave cover into the number of PAID days in a
 * payroll period. Pure (no DB), so it is unit-tested directly.
 *
 * It works DAY BY DAY rather than adding totals, which fixes four things a totals-based sum gets wrong:
 *   1. Only the employee's WORKING days count. Showing up on a weekly off or holiday doesn't cancel out an
 *      absence on a working day (it is reported as `offDayWorked` for the reviewer instead).
 *   2. Leave is clipped to the period and counted only on working days, so a leave spanning two months is split
 *      between them, and a holiday inside a leave costs nothing.
 *   3. A day covered by both attendance and leave (e.g. half-day leave + half a day worked) is capped at 1 paid
 *      day instead of being double counted against another day's absence.
 *   4. Earned Leave auto-deducted for an absent/short day (jobs/leaveAutoDeduction.ts) counts as that day being
 *      paid-by-leave. Otherwise the employee would lose the leave balance AND the salary for the same day.
 */
export interface DayCreditInput {
  /** IST date keys ("YYYY-MM-DD") of the employee's working days inside their employment window. */
  workingKeys: string[];
  /** Attendance as a fraction of a day (1 = present, 0.5 = half day) per date; any date, working or not. */
  attendance: { key: string; fraction: number }[];
  /** Approved paid leave. `totalDays` < 1 on a single day means a half-day leave. */
  leaves: { startKey: string; endKey: string; totalDays: number }[];
  /** Days of Earned Leave auto-deducted for a date (see EarnedLeaveDeduction). */
  earnedLeaveCover: { key: string; amount: number }[];
}

export interface DayCreditResult {
  paidDays: number;       // sum over working days of min(1, present + leave + EL cover)
  presentDays: number;    // working-day presence (display)
  paidLeaveDays: number;  // paidDays - presentDays: days paid through leave / earned-leave cover (display)
  offDayWorked: number;   // presence on non-working days (weekly off / holiday) — NOT paid as extra days
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function keysBetween(startKey: string, endKey: string): string[] {
  const keys: string[] = [];
  let cur = startKey;
  for (let i = 0; i < 400 && cur <= endKey; i++) { keys.push(cur); cur = addDaysToDateKey(cur, 1); }
  return keys;
}

export function computeDayCredits(input: DayCreditInput): DayCreditResult {
  const working = new Set(input.workingKeys);

  const present = new Map<string, number>();
  let offDayWorked = 0;
  for (const a of input.attendance) {
    if (!(a.fraction > 0)) continue;
    if (!working.has(a.key)) { offDayWorked += a.fraction; continue; }
    present.set(a.key, Math.min(1, Math.max(present.get(a.key) || 0, a.fraction)));
  }

  const leave = new Map<string, number>();
  for (const l of input.leaves) {
    const single = l.startKey === l.endKey;
    const perDay = single && l.totalDays < 1 ? l.totalDays : 1;
    for (const key of keysBetween(l.startKey, l.endKey)) {
      if (!working.has(key)) continue; // outside the period/employment window, a weekly off, or a holiday
      leave.set(key, Math.min(1, (leave.get(key) || 0) + perDay));
    }
  }

  const cover = new Map<string, number>();
  for (const c of input.earnedLeaveCover) {
    if (!working.has(c.key) || !(c.amount > 0)) continue;
    cover.set(c.key, Math.min(1, (cover.get(c.key) || 0) + c.amount));
  }

  let paid = 0;
  let presentDays = 0;
  for (const key of input.workingKeys) {
    const p = present.get(key) || 0;
    paid += Math.min(1, p + (leave.get(key) || 0) + (cover.get(key) || 0));
    presentDays += p;
  }
  return { paidDays: r2(paid), presentDays: r2(presentDays), paidLeaveDays: r2(paid - presentDays), offDayWorked: r2(offDayWorked) };
}
