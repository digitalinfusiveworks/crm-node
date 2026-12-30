/**
 * Pure helpers exported from controllers. Mongoose models are imported
 * transitively but never queried here, so no database is needed.
 */
import { countWorkingDays } from '../../../src/controllers/leave';
import { normalizeCompanyName } from '../../../src/controllers/clients';
import { bucketRangeFor } from '../../../src/controllers/followUps';
import { DEFAULT_SHIFT } from '../../../src/controllers/shift';
import { LEAD_STATUS_OPTIONS, DEFAULT_LEAD_STATUS, LEAD_SOURCE_OPTIONS } from '../../../src/constants/leadOptions';
import { istDayStart } from '../../../src/utils/istDate';

describe('controllers/leave — countWorkingDays', () => {
  // Mon 2026-06-01 … Sun 2026-06-07 (IST day starts)
  const mon = istDayStart(2026, 5, 1);
  const sun = istDayStart(2026, 5, 7);

  it('TC-UNIT-LEAVE-001 counts Mon–Fri with the default Sat/Sun weekend', () => {
    expect(countWorkingDays(mon, sun)).toBe(5);
  });

  it('TC-UNIT-LEAVE-002 a single working day counts as 1 (inclusive range)', () => {
    expect(countWorkingDays(mon, mon)).toBe(1);
  });

  it('TC-UNIT-LEAVE-003 a weekend-only range counts 0', () => {
    expect(countWorkingDays(istDayStart(2026, 5, 6), sun)).toBe(0);
  });

  it('TC-UNIT-LEAVE-004 honours a custom weekly-off (Sunday only)', () => {
    expect(countWorkingDays(mon, sun, [0])).toBe(6);
  });

  it('TC-UNIT-LEAVE-005 end before start counts 0', () => {
    expect(countWorkingDays(sun, mon)).toBe(0);
  });

  it('TC-UNIT-LEAVE-006 spans month boundaries (two full weeks = 10)', () => {
    expect(countWorkingDays(istDayStart(2026, 5, 29), istDayStart(2026, 6, 12))).toBe(10);
  });
});

describe('controllers/clients — normalizeCompanyName', () => {
  it.each([
    ['  Acme   Corp  ', 'acme corp'],
    ['ACME\tCorp\n', 'acme corp'],
    ['', ''],
    [undefined as any, ''],
  ])('TC-UNIT-CLIENT-001 %p → %p', (input, expected) => {
    expect(normalizeCompanyName(input)).toBe(expected);
  });
});

describe('controllers/followUps — bucketRangeFor', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-06-10T06:00:00.000Z'))); // 11:30 IST
  afterEach(() => jest.useRealTimers());

  it('TC-UNIT-FUP-001 overdue = strictly before today (IST)', () => {
    expect(bucketRangeFor('overdue')).toEqual({ $lt: new Date('2026-06-09T18:30:00.000Z') });
  });

  it('TC-UNIT-FUP-002 today = the whole IST day', () => {
    expect(bucketRangeFor('today')).toEqual({
      $gte: new Date('2026-06-09T18:30:00.000Z'),
      $lte: new Date('2026-06-10T18:29:59.999Z'),
    });
  });

  it('TC-UNIT-FUP-003 upcoming = tomorrow through N days ahead', () => {
    expect(bucketRangeFor('upcoming', 7)).toEqual({
      $gte: new Date('2026-06-10T18:30:00.000Z'),
      $lte: new Date('2026-06-17T18:29:59.999Z'),
    });
  });
});

describe('constants/leadOptions & DEFAULT_SHIFT', () => {
  it('TC-UNIT-CONST-001 default lead status is one of the allowed statuses', () => {
    expect(LEAD_STATUS_OPTIONS).toContain(DEFAULT_LEAD_STATUS);
    expect(new Set(LEAD_STATUS_OPTIONS).size).toBe(LEAD_STATUS_OPTIONS.length);
    expect(new Set(LEAD_SOURCE_OPTIONS).size).toBe(LEAD_SOURCE_OPTIONS.length);
  });

  it('TC-UNIT-CONST-002 the default shift is a valid HH:mm window', () => {
    expect(DEFAULT_SHIFT).toEqual({ name: 'General Shift', startTime: '09:00', endTime: '18:00' });
    expect(DEFAULT_SHIFT.startTime < DEFAULT_SHIFT.endTime).toBe(true);
  });
});
