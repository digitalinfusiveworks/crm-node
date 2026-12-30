/**
 * Formats decimal hours (e.g. 8.98) into a human-readable "Xh Ym" label
 * (e.g. "8h 59m") for API responses.
 *
 * Decimal hours are correct for storage/math (summing, averaging), but read
 * strangely to humans when displayed raw — 8.98h looks like it should map to
 * a clock duration of "8:98", when it actually means 8h + 0.98*60 = 59 min.
 * This never touches the stored value; it's a response-shaping helper only.
 */
export function formatHoursLabel(hours?: number | null): string | null {
  if (hours == null || Number.isNaN(hours)) return null;

  const totalMinutes = Math.round(hours * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;

  if (h <= 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/**
 * Takes a Mongoose document (or plain object) with an optional `hoursWorked`
 * field and returns a plain object with `hoursWorkedLabel` added, ready to
 * send in a JSON response. Does not mutate or save the original document.
 */
export function withHoursLabel<T extends { hoursWorked?: number | null }>(
  record: T,
): T & { hoursWorkedLabel: string | null } {
  const obj: any = typeof (record as any).toObject === 'function' ? (record as any).toObject() : record;
  return { ...obj, hoursWorkedLabel: formatHoursLabel(obj.hoursWorked) };
}
