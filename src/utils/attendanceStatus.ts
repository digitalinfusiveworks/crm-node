/**
 * Shared logic for turning "hours worked in a day" into a workspace-configurable
 * present / half-day / absent classification, and into a proportional Earned
 * Leave deduction amount. Used by:
 *   - controllers/attendance.ts  (checkOut — sets Attendance.dayStatus)
 *   - jobs/autoCheckout.ts       (forced checkout — sets Attendance.dayStatus)
 *   - jobs/leaveAutoDeduction.ts (nightly job — computes the deduction amount)
 *   - scripts/backfillAttendanceDayStatus.ts (historical backfill)
 *
 * Applies identically to WFH and in-office check-ins — WFH is not exempted
 * from hours-based classification (matches existing behavior; nothing in the
 * codebase has ever special-cased 'wfh' for hours purposes).
 */

export interface AttendanceThresholds {
  dailyRequiredHours: number;
  minimumPresentHours: number;
  minimumHalfDayHours: number;
}

/** Matches the Mongoose defaults on User.attendanceSettings — used only as a
 *  defensive fallback (e.g. a workspace whose User doc failed to resolve). */
export const DEFAULT_ATTENDANCE_SETTINGS: AttendanceThresholds = {
  dailyRequiredHours: 8,
  minimumPresentHours: 8,
  minimumHalfDayHours: 4,
};

export type DayStatus = 'present' | 'half_day' | 'absent';

/**
 * Classifies a day's hoursWorked against the workspace's configured
 * thresholds. hoursWorked >= minimumPresentHours -> 'present';
 * hoursWorked >= minimumHalfDayHours -> 'half_day'; otherwise 'absent'.
 */
export function computeDayStatus(
  hoursWorked: number | undefined | null,
  thresholds: AttendanceThresholds = DEFAULT_ATTENDANCE_SETTINGS,
): DayStatus {
  const hours = hoursWorked ?? 0;
  if (hours >= thresholds.minimumPresentHours) return 'present';
  if (hours >= thresholds.minimumHalfDayHours) return 'half_day';
  return 'absent';
}

/**
 * Proportional Earned Leave deduction for a short day — NOT a fixed step
 * table. Scales continuously with how far short of minimumPresentHours the
 * member fell:
 *   hoursWorked >= minimumPresentHours -> 0
 *   hoursWorked === 0                  -> 1.0 (full day)
 *   in between                         -> (minimumPresentHours - hoursWorked) / minimumPresentHours
 * Rounded to the nearest 0.25 day to match existing leave-balance granularity.
 */
export function computeShortHoursDeduction(
  hoursWorked: number | undefined | null,
  minimumPresentHours: number,
): number {
  const hours = hoursWorked ?? 0;
  if (!minimumPresentHours || minimumPresentHours <= 0) return 0;

  const raw = (minimumPresentHours - hours) / minimumPresentHours;
  const clamped = Math.min(1, Math.max(0, raw));
  return Math.round(clamped * 4) / 4; // nearest 0.25
}

/**
 * Earned Leave for a day that fell short of `requiredHours`, measured in DAYS (nearest 0.25):
 * the missing hours as a fraction of a FULL day. For an ordinary day (required = full day) this is
 * exactly computeShortHoursDeduction; for a half-day WFH (required = half a day) missing 2h of
 * 4h costs 2/8 = 0.25 day, and a complete half-day costs nothing.
 */
export function computeShortfallDeduction(
  hoursWorked: number | undefined | null,
  requiredHours: number,
  fullDayHours: number,
): number {
  if (!(fullDayHours > 0) || !(requiredHours > 0)) return 0;
  const missing = Math.max(0, requiredHours - (hoursWorked ?? 0));
  return Math.round(Math.min(1, missing / fullDayHours) * 4) / 4;
}

/**
 * How far a finished day fell short of the required hours, and the Earned Leave the nightly
 * job (jobs/leaveAutoDeduction.ts) will take for it. Same inputs and same formula as that job
 * (computeShortHoursDeduction), so what the member is told at checkout is what gets deducted.
 * Returns null when the day is complete.
 */
export interface DayShortfall {
  requiredHours:   number;
  workedHours:     number;
  missingHours:    number;
  missingLabel:    string; // "1h 30m"
  deductionDays:   number; // nearest 0.25, 0 only when nothing is missing
}

export function computeDayShortfall(
  hoursWorked: number | undefined | null,
  minimumPresentHours: number,
  requiredHours: number = minimumPresentHours, // less than a full day only for a half-day WFH
): DayShortfall | null {
  if (!minimumPresentHours || minimumPresentHours <= 0 || !(requiredHours > 0)) return null;
  const worked = Math.max(0, hoursWorked ?? 0);
  const missing = Math.round((requiredHours - worked) * 100) / 100;
  if (missing <= 0) return null;

  const totalMinutes = Math.round(missing * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  const missingLabel = h > 0 ? (m > 0 ? `${h}h ${m}m` : `${h}h`) : `${m}m`;

  return {
    requiredHours,
    workedHours:   Math.round(worked * 100) / 100,
    missingHours:  missing,
    missingLabel,
    deductionDays: computeShortfallDeduction(worked, requiredHours, minimumPresentHours),
  };
}
