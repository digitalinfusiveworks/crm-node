import {
  computeDayStatus,
  computeShortHoursDeduction,
  DEFAULT_ATTENDANCE_SETTINGS,
} from '../../../src/utils/attendanceStatus';

describe('utils/attendanceStatus — computeDayStatus', () => {
  it.each([
    [10, 'present'],
    [8, 'present'],
    [7.99, 'half_day'],
    [4, 'half_day'],
    [3.99, 'absent'],
    [0, 'absent'],
  ])('TC-UNIT-ATT-001 %s hours → %s with default thresholds', (hours, expected) => {
    expect(computeDayStatus(hours)).toBe(expected);
  });

  it('TC-UNIT-ATT-002 treats null/undefined hours as absent', () => {
    expect(computeDayStatus(null)).toBe('absent');
    expect(computeDayStatus(undefined)).toBe('absent');
  });

  it('TC-UNIT-ATT-003 honours custom workspace thresholds', () => {
    const t = { dailyRequiredHours: 9, minimumPresentHours: 6, minimumHalfDayHours: 3 };
    expect(computeDayStatus(6, t)).toBe('present');
    expect(computeDayStatus(5, t)).toBe('half_day');
    expect(computeDayStatus(2.5, t)).toBe('absent');
  });

  it('TC-UNIT-ATT-004 default thresholds match the User model defaults', () => {
    expect(DEFAULT_ATTENDANCE_SETTINGS).toEqual({ dailyRequiredHours: 8, minimumPresentHours: 8, minimumHalfDayHours: 4 });
  });
});

describe('utils/attendanceStatus — computeShortHoursDeduction', () => {
  it.each([
    [8, 0],
    [9, 0],
    [0, 1],
    [4, 0.5],
    [6, 0.25],
    [2, 0.75],
    [7, 0.25], // 1/8 = 0.125 → ×4 = 0.5 → Math.round rounds half up → 0.25
    [5, 0.5], // 3/8 = 0.375 → 0.5
  ])('TC-UNIT-ATT-005 %s hours of 8 → %s day deduction', (hours, expected) => {
    expect(computeShortHoursDeduction(hours, 8)).toBe(expected);
  });

  it('TC-UNIT-ATT-006 null hours counts as a full-day deduction', () => {
    expect(computeShortHoursDeduction(null, 8)).toBe(1);
  });

  it('TC-UNIT-ATT-007 zero / negative minimumPresentHours never deducts', () => {
    expect(computeShortHoursDeduction(0, 0)).toBe(0);
    expect(computeShortHoursDeduction(0, -4)).toBe(0);
  });

  it('TC-UNIT-ATT-008 result is always within [0, 1] and a multiple of 0.25', () => {
    for (let h = -2; h <= 12; h += 0.1) {
      const d = computeShortHoursDeduction(h, 8);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(1);
      expect((d * 4) % 1).toBe(0);
    }
  });
});
