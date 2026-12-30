/**
 * Freezes only `Date` (not timers / nextTick) so time-dependent business rules
 * (shift lateness, IST day boundaries, "no past dates") are deterministic,
 * while Mongoose, Supertest and the MongoDB driver keep working normally.
 */
const REAL_TIMERS = [
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
  'nextTick', 'queueMicrotask', 'hrtime', 'performance',
];

export function freezeTime(iso: string | Date): void {
  jest.useFakeTimers({ doNotFake: REAL_TIMERS as any, now: new Date(iso) });
}

export function setTime(iso: string | Date): void {
  jest.setSystemTime(new Date(iso));
}

export function unfreezeTime(): void {
  jest.useRealTimers();
}

/** UTC ISO string for an IST wall-clock time, e.g. ist('2026-06-10', '09:00'). */
export function ist(date: string, time = '00:00'): string {
  const [h, m] = time.split(':').map(Number);
  const [y, mo, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, m) - 5.5 * 3600_000).toISOString();
}
