import {
  istDateKey,
  istDayStart,
  startOfISTDay,
  endOfISTDay,
  istWeekday,
  istYearMonth,
  istMinutesSinceMidnight,
  istDateTime,
  istDateTimeFromKey,
  istTimeString,
  istMonthRange,
  todayISTDate,
} from '../../../src/utils/istDate';

// IST = UTC+05:30. 2026-01-15T20:00:00Z is already 2026-01-16 01:30 IST.
const lateEveningUtc = new Date('2026-01-15T20:00:00.000Z');

describe('utils/istDate', () => {
  it('TC-UNIT-IST-001 istDateKey buckets an instant into the IST calendar day', () => {
    expect(istDateKey(new Date('2026-01-15T18:29:59.999Z'))).toBe('2026-01-15');
    expect(istDateKey(new Date('2026-01-15T18:30:00.000Z'))).toBe('2026-01-16');
    expect(istDateKey(lateEveningUtc)).toBe('2026-01-16');
  });

  it('TC-UNIT-IST-002 istDayStart returns 00:00 IST as a UTC instant', () => {
    expect(istDayStart(2026, 0, 16).toISOString()).toBe('2026-01-15T18:30:00.000Z');
  });

  it('TC-UNIT-IST-003 startOfISTDay / endOfISTDay bracket the IST day', () => {
    expect(startOfISTDay(lateEveningUtc).toISOString()).toBe('2026-01-15T18:30:00.000Z');
    expect(endOfISTDay(lateEveningUtc).toISOString()).toBe('2026-01-16T18:29:59.999Z');
  });

  it('TC-UNIT-IST-004 istWeekday uses the IST day, not the UTC day', () => {
    // 2026-01-15 is a Thursday (4); in IST this instant is Friday (5).
    expect(lateEveningUtc.getUTCDay()).toBe(4);
    expect(istWeekday(lateEveningUtc)).toBe(5);
  });

  it('TC-UNIT-IST-005 istYearMonth rolls over at IST month boundaries', () => {
    expect(istYearMonth(new Date('2026-01-31T19:00:00.000Z'))).toEqual({ year: 2026, month: 1 });
    expect(istYearMonth(new Date('2026-12-31T19:00:00.000Z'))).toEqual({ year: 2027, month: 0 });
  });

  it('TC-UNIT-IST-006 istMinutesSinceMidnight', () => {
    expect(istMinutesSinceMidnight(lateEveningUtc)).toBe(90); // 01:30 IST
    expect(istMinutesSinceMidnight(new Date('2026-01-15T18:30:00.000Z'))).toBe(0);
  });

  it('TC-UNIT-IST-007 istDateTime / istDateTimeFromKey build IST wall-clock instants', () => {
    expect(istDateTime(2026, 5, 1, 9, 30).toISOString()).toBe('2026-06-01T04:00:00.000Z');
    expect(istDateTimeFromKey('2026-06-01', '09:30').toISOString()).toBe('2026-06-01T04:00:00.000Z');
  });

  it('TC-UNIT-IST-008 istTimeString formats HH:mm in IST (24h)', () => {
    expect(istTimeString(new Date('2026-06-01T04:00:00.000Z'))).toBe('09:30');
    expect(istTimeString(new Date('2026-06-01T18:45:00.000Z'))).toBe('00:15');
  });

  it('TC-UNIT-IST-009 istMonthRange covers the whole IST month (incl. leap Feb)', () => {
    const { from, to } = istMonthRange('2028-02');
    expect(from.toISOString()).toBe('2028-01-31T18:30:00.000Z');
    expect(to.toISOString()).toBe('2028-02-29T18:29:59.999Z');
  });

  it('TC-UNIT-IST-010 istMonthRange handles December → January rollover', () => {
    const { to } = istMonthRange('2026-12');
    expect(to.toISOString()).toBe('2026-12-31T18:29:59.999Z');
  });

  describe('with a frozen clock', () => {
    beforeEach(() => jest.useFakeTimers().setSystemTime(lateEveningUtc));
    afterEach(() => jest.useRealTimers());

    it('TC-UNIT-IST-011 defaults use "now" (todayISTDate, istMonthRange)', () => {
      expect(todayISTDate().toISOString()).toBe('2026-01-15T18:30:00.000Z');
      expect(istDateKey()).toBe('2026-01-16');
      expect(istMonthRange().from.toISOString()).toBe('2025-12-31T18:30:00.000Z');
    });
  });
});
