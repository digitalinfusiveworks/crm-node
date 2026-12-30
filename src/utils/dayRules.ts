/** Small shared rules about one attendance day, used by every screen and job so they agree. */
import { AttendanceThresholds, computeDayStatus, DayStatus } from './attendanceStatus';

/**
 * Present / half-day / absent for the hours this person OWED that day. `requiredHours` is lower than a full day
 * only for a half-day WFH: doing that half is a complete day.
 */
export function dayStatusFor(
  hoursWorked: number | null | undefined, settings: AttendanceThresholds, requiredHours?: number,
): DayStatus {
  if (requiredHours && requiredHours < settings.minimumPresentHours && (hoursWorked ?? 0) >= requiredHours) return 'present';
  return computeDayStatus(hoursWorked, settings);
}

/**
 * The person never checked out, so the system closed the day at 11:59 PM. Those hours are a guess: the day is
 * not counted until an Admin sets the real times (or a correction is approved).
 */
export function needsReview(record: any): boolean {
  return Boolean(record.isAutoCheckout && record.requiresReview && record.correctionStatus !== 'approved');
}
