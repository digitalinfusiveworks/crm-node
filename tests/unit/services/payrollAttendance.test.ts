/**
 * Day-by-day paid-day credit: working days only, leave clipped to the period, per-day cap, earned-leave cover.
 */
import { computeDayCredits } from '../../../src/services/payrollAttendance';

// Mon 4 May – Fri 8 May 2026 and Mon 11 – Fri 15 May: ten working days; Sat 9 / Sun 10 are weekly offs.
const working = ['2026-05-04', '2026-05-05', '2026-05-06', '2026-05-07', '2026-05-08', '2026-05-11', '2026-05-12', '2026-05-13', '2026-05-14', '2026-05-15'];
const present = (keys: string[], fraction = 1) => keys.map((key) => ({ key, fraction }));

describe('services/payrollAttendance.computeDayCredits', () => {
  it('TC-UNIT-ATT-001 attendance on every working day = every day paid', () => {
    expect(computeDayCredits({ workingKeys: working, attendance: present(working), leaves: [], earnedLeaveCover: [] }))
      .toEqual({ paidDays: 10, presentDays: 10, paidLeaveDays: 0, offDayWorked: 0 });
  });

  it('TC-UNIT-ATT-002 [was a bug] working a Saturday/Sunday does NOT cancel out an absence on a working day', () => {
    const r = computeDayCredits({
      workingKeys: working,
      attendance: [...present(working.slice(0, 8)), ...present(['2026-05-09', '2026-05-10'])], // 8 weekdays + 2 weekend days
      leaves: [], earnedLeaveCover: [],
    });
    expect(r.paidDays).toBe(8);
    expect(r.offDayWorked).toBe(2);
  });

  it('TC-UNIT-ATT-003 leave is counted only on working days (weekend and holiday inside the range cost nothing)', () => {
    // Leave Fri 8 – Mon 11; Sat/Sun are off. A holiday on Mon 11 is simply not in workingKeys.
    const noHoliday = computeDayCredits({ workingKeys: working, attendance: [], leaves: [{ startKey: '2026-05-08', endKey: '2026-05-11', totalDays: 2 }], earnedLeaveCover: [] });
    expect(noHoliday.paidDays).toBe(2);
    const withHoliday = computeDayCredits({ workingKeys: working.filter((k) => k !== '2026-05-11'), attendance: [], leaves: [{ startKey: '2026-05-08', endKey: '2026-05-11', totalDays: 2 }], earnedLeaveCover: [] });
    expect(withHoliday.paidDays).toBe(1);
  });

  it('TC-UNIT-ATT-004 [was a bug] a leave spanning two months is clipped to the days inside THIS period', () => {
    // Leave 28 Apr – 6 May, but this period only has working days from 4 May on.
    const r = computeDayCredits({ workingKeys: working, attendance: [], leaves: [{ startKey: '2026-04-28', endKey: '2026-05-06', totalDays: 7 }], earnedLeaveCover: [] });
    expect(r.paidDays).toBe(3); // 4, 5, 6 May only
  });

  it('TC-UNIT-ATT-005 half-day leave + half a day worked = one paid day; never more than one', () => {
    const r = computeDayCredits({
      workingKeys: working, attendance: present(['2026-05-04'], 0.5),
      leaves: [{ startKey: '2026-05-04', endKey: '2026-05-04', totalDays: 0.5 }], earnedLeaveCover: [],
    });
    expect(r.paidDays).toBe(1);
    const over = computeDayCredits({ workingKeys: working, attendance: present(['2026-05-04']), leaves: [{ startKey: '2026-05-04', endKey: '2026-05-04', totalDays: 1 }], earnedLeaveCover: [] });
    expect(over.paidDays).toBe(1);
  });

  it('TC-UNIT-ATT-006 [was a bug] a day paid by auto-deducted Earned Leave is not also salary loss', () => {
    const r = computeDayCredits({ workingKeys: working, attendance: present(working.slice(1)), leaves: [], earnedLeaveCover: [{ key: '2026-05-04', amount: 1 }] });
    expect(r.paidDays).toBe(10);
    expect(r.paidLeaveDays).toBe(1);
  });

  it('TC-UNIT-ATT-007 a short day (half day worked) plus a 0.25 earned-leave deduction = 0.75 of a day', () => {
    const r = computeDayCredits({ workingKeys: ['2026-05-04'], attendance: present(['2026-05-04'], 0.5), leaves: [], earnedLeaveCover: [{ key: '2026-05-04', amount: 0.25 }] });
    expect(r.paidDays).toBe(0.75);
  });

  it('TC-UNIT-ATT-008 only the employed window counts: a joiner\'s earlier days are ignored', () => {
    const joinerKeys = working.slice(5); // joined Mon 11 May
    const r = computeDayCredits({ workingKeys: joinerKeys, attendance: present(working), leaves: [], earnedLeaveCover: [] });
    expect(r.paidDays).toBe(5);
  });
});
