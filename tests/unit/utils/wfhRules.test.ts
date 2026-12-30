/**
 * Pure WFH rules (utils/wfhRules.ts) and the checkout shortfall calculation
 * (utils/attendanceStatus.ts › computeDayShortfall). No database.
 */
import {
  effectiveWfhLimit, validateWfhLimitInput, wfhRequestsConflict, wfhDurationLabel, wfhRequiredHours, WfhSlot,
} from '../../../src/utils/wfhRules';
import { computeDayShortfall, computeShortHoursDeduction, computeShortfallDeduction } from '../../../src/utils/attendanceStatus';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const full = (a: string, b = a): WfhSlot => ({ startDate: d(a), endDate: d(b) });
const half = (day: string, period: 'morning' | 'afternoon'): WfhSlot =>
  ({ startDate: d(day), endDate: d(day), isHalfDay: true, halfDayPeriod: period });

describe('utils/wfhRules — effectiveWfhLimit', () => {
  it('TC-UNIT-WFH-001 @smoke a personal limit wins over the workspace default', () => {
    expect(effectiveWfhLimit(10, 2)).toEqual({ limit: 10, isCustom: true });
  });

  it('TC-UNIT-WFH-002 @regression a personal limit can also be LOWER than the default', () => {
    expect(effectiveWfhLimit(1, 5)).toEqual({ limit: 1, isCustom: true });
  });

  it.each([[null], [undefined], [0], [-3], [NaN]])(
    'TC-UNIT-WFH-003 @regression %p falls back to the workspace default',
    (override) => {
      expect(effectiveWfhLimit(override as any, 2)).toEqual({ limit: 2, isCustom: false });
    },
  );
});

describe('utils/wfhRules — validateWfhLimitInput', () => {
  it.each([[1], [2], [30], [365]])('TC-UNIT-WFH-004 @smoke accepts %p', (v) => {
    expect(validateWfhLimitInput(v)).toEqual({ ok: true, value: v });
  });

  it('TC-UNIT-WFH-005 @smoke null means "back to the workspace default"', () => {
    expect(validateWfhLimitInput(null)).toEqual({ ok: true, value: null });
  });

  it.each([[0], [366], [-1], [1.5], ['3'], [undefined], [NaN], [true], [{}]])(
    'TC-UNIT-WFH-006 @regression rejects %p',
    (v) => {
      expect(validateWfhLimitInput(v as any).ok).toBe(false);
    },
  );
});

describe('utils/wfhRules — wfhRequestsConflict', () => {
  it('TC-UNIT-WFH-007 @smoke a morning and an afternoon request on the same day can coexist', () => {
    expect(wfhRequestsConflict(half('2026-06-10', 'morning'), half('2026-06-10', 'afternoon'))).toBe(false);
  });

  it('TC-UNIT-WFH-008 @smoke two requests for the SAME half clash', () => {
    expect(wfhRequestsConflict(half('2026-06-10', 'morning'), half('2026-06-10', 'morning'))).toBe(true);
  });

  it('TC-UNIT-WFH-009 @smoke a half-day inside a full-day range clashes (either order)', () => {
    expect(wfhRequestsConflict(half('2026-06-11', 'afternoon'), full('2026-06-10', '2026-06-12'))).toBe(true);
    expect(wfhRequestsConflict(full('2026-06-10', '2026-06-12'), half('2026-06-11', 'afternoon'))).toBe(true);
  });

  it('TC-UNIT-WFH-010 @regression ranges that only touch at an edge day still clash (inclusive)', () => {
    expect(wfhRequestsConflict(full('2026-06-10', '2026-06-11'), full('2026-06-11', '2026-06-12'))).toBe(true);
  });

  it('TC-UNIT-WFH-011 @regression non-overlapping ranges never clash', () => {
    expect(wfhRequestsConflict(full('2026-06-10'), full('2026-06-11'))).toBe(false);
    expect(wfhRequestsConflict(half('2026-06-10', 'morning'), half('2026-06-11', 'morning'))).toBe(false);
  });
});

describe('utils/wfhRules — wfhDurationLabel', () => {
  it('TC-UNIT-WFH-012 @regression reads naturally for half-days and whole days', () => {
    expect(wfhDurationLabel(0.5, true, 'afternoon')).toBe('half-day (afternoon)');
    expect(wfhDurationLabel(0.5, true)).toBe('half-day');
    expect(wfhDurationLabel(3, false)).toBe('3 day(s)');
    expect(wfhDurationLabel(1)).toBe('1 day(s)');
  });
});

describe('utils/attendanceStatus — computeDayShortfall (what is told at checkout)', () => {
  it('TC-UNIT-WFH-013 @smoke a complete day has no shortfall', () => {
    expect(computeDayShortfall(8, 8)).toBeNull();
    expect(computeDayShortfall(9.5, 8)).toBeNull();
  });

  it('TC-UNIT-WFH-014 @smoke reports the time still owed and the Earned Leave it will cost', () => {
    // 6.5h of an 8h day → 1h 30m short → (8-6.5)/8 = 0.1875 → nearest 0.25 = 0.25 day
    expect(computeDayShortfall(6.5, 8)).toEqual({
      requiredHours: 8, workedHours: 6.5, missingHours: 1.5, missingLabel: '1h 30m', deductionDays: 0.25,
    });
  });

  it('TC-UNIT-WFH-015 @regression half a day worked costs half a day', () => {
    expect(computeDayShortfall(4, 8)).toMatchObject({ missingHours: 4, missingLabel: '4h', deductionDays: 0.5 });
  });

  it('TC-UNIT-WFH-016 @regression the number shown equals the number the nightly job deducts', () => {
    for (const worked of [0, 0.5, 2, 3.75, 5, 7.9]) {
      expect(computeDayShortfall(worked, 8)!.deductionDays).toBe(computeShortHoursDeduction(worked, 8));
    }
  });

  it('TC-UNIT-WFH-017 @regression nothing worked / minutes-only / bad config', () => {
    expect(computeDayShortfall(0, 8)).toMatchObject({ missingLabel: '8h', deductionDays: 1 });
    expect(computeDayShortfall(7.75, 8)).toMatchObject({ missingLabel: '15m' });
    expect(computeDayShortfall(undefined, 8)).toMatchObject({ workedHours: 0, deductionDays: 1 });
    expect(computeDayShortfall(3, 0)).toBeNull();
  });
});

describe('utils/wfhRules — wfhRequiredHours (what is owed on a WFH day)', () => {
  const T = { minimumPresentHours: 8, minimumHalfDayHours: 4 };
  const H = (p: 'morning' | 'afternoon') => ({ isHalfDay: true, halfDayPeriod: p });

  it('TC-UNIT-WFH-018 @smoke ONE half-day WFH (either half) only owes half a day', () => {
    expect(wfhRequiredHours([H('morning')], T)).toEqual({ requiredHours: 4, halfDayOnly: true });
    expect(wfhRequiredHours([H('afternoon')], T)).toEqual({ requiredHours: 4, halfDayOnly: true });
  });

  it('TC-UNIT-WFH-019 @smoke no WFH, or a whole-day WFH, owes the full day', () => {
    expect(wfhRequiredHours([], T)).toEqual({ requiredHours: 8, halfDayOnly: false });
    expect(wfhRequiredHours([{ isHalfDay: false, halfDayPeriod: null }], T)).toEqual({ requiredHours: 8, halfDayOnly: false });
    expect(wfhRequiredHours([{}], T)).toEqual({ requiredHours: 8, halfDayOnly: false }); // legacy rows have no isHalfDay
  });

  it('TC-UNIT-WFH-020 @regression morning + afternoon together is a whole WFH day → full day', () => {
    expect(wfhRequiredHours([H('morning'), H('afternoon')], T)).toEqual({ requiredHours: 8, halfDayOnly: false });
  });

  it('TC-UNIT-WFH-021 @regression a half-day alongside a whole-day request owes the full day', () => {
    expect(wfhRequiredHours([H('morning'), { isHalfDay: false }], T)).toMatchObject({ requiredHours: 8 });
  });

  it('TC-UNIT-WFH-022 @regression uses the workspace\'s own half-day threshold', () => {
    expect(wfhRequiredHours([H('morning')], { minimumPresentHours: 9, minimumHalfDayHours: 4.5 }).requiredHours).toBe(4.5);
  });

  it('TC-UNIT-WFH-023 @regression a misconfigured threshold stays strict instead of excusing the day', () => {
    expect(wfhRequiredHours([H('morning')], { minimumPresentHours: 8, minimumHalfDayHours: 8 }).requiredHours).toBe(8);
    expect(wfhRequiredHours([H('morning')], { minimumPresentHours: 8, minimumHalfDayHours: 0 }).requiredHours).toBe(8);
  });
});

describe('utils/attendanceStatus — computeShortfallDeduction (half-day aware)', () => {
  it('TC-UNIT-WFH-024 @smoke for an ordinary day it equals the existing full-day formula', () => {
    for (const w of [0, 1.5, 4, 6.5, 8, 10]) {
      expect(computeShortfallDeduction(w, 8, 8)).toBe(computeShortHoursDeduction(w, 8));
    }
  });

  it('TC-UNIT-WFH-025 @smoke a half-day WFH: the missing hours count against a FULL day', () => {
    expect(computeShortfallDeduction(4, 4, 8)).toBe(0);    // completed the half → nothing
    expect(computeShortfallDeduction(5, 4, 8)).toBe(0);    // more than the half → nothing
    expect(computeShortfallDeduction(2, 4, 8)).toBe(0.25); // 2h of 4h missing = 2/8 day
    expect(computeShortfallDeduction(0, 4, 8)).toBe(0.5);  // nothing done = the half owed
  });

  it('TC-UNIT-WFH-026 @regression bad inputs deduct nothing', () => {
    expect(computeShortfallDeduction(3, 0, 8)).toBe(0);
    expect(computeShortfallDeduction(3, 4, 0)).toBe(0);
  });

  it('TC-UNIT-WFH-027 @smoke checkout message for a half-day WFH shows the HALF-day requirement', () => {
    expect(computeDayShortfall(4, 8, 4)).toBeNull();
    expect(computeDayShortfall(2.5, 8, 4)).toEqual({
      requiredHours: 4, workedHours: 2.5, missingHours: 1.5, missingLabel: '1h 30m', deductionDays: 0.25,
    });
    // unchanged default: no third argument = a full day
    expect(computeDayShortfall(6.5, 8)).toMatchObject({ requiredHours: 8, missingHours: 1.5 });
  });
});
