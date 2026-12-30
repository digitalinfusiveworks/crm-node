/** services/wfhDay.ts — looks up the member's approved WFH on a date and applies the half-day rule. */
jest.mock('../../../src/models/WFHRequest', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/Attendance', () => ({ __esModule: true, default: { updateMany: jest.fn() } }));

import WFHRequest from '../../../src/models/WFHRequest';
import Attendance from '../../../src/models/Attendance';
import { requiredHoursOnDay, markTodayAsWfh } from '../../../src/services/wfhDay';
import { todayISTDate } from '../../../src/utils/istDate';

const T = { minimumPresentHours: 8, minimumHalfDayHours: 4 };
const day = new Date('2026-06-09T18:30:00.000Z');
function found(rows: any[]) {
  const chain: any = { select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(rows) };
  (WFHRequest.find as jest.Mock).mockReturnValue(chain);
  return chain;
}

describe('services/wfhDay — requiredHoursOnDay', () => {
  it('TC-WFH-DAY-001 @smoke queries only the member\'s APPROVED requests that cover the date', async () => {
    found([]);
    await requiredHoursOnDay('m1', day, T);
    expect((WFHRequest.find as jest.Mock).mock.calls[0][0]).toEqual({
      requestedBy: 'm1', status: 'approved', startDate: { $lte: day }, endDate: { $gte: day },
    });
  });

  it('TC-WFH-DAY-002 @smoke no WFH → full day', async () => {
    found([]);
    expect(await requiredHoursOnDay('m1', day, T)).toEqual({ requiredHours: 8, halfDayOnly: false });
  });

  it('TC-WFH-DAY-003 @smoke one half-day → half a day', async () => {
    found([{ isHalfDay: true, halfDayPeriod: 'afternoon' }]);
    expect(await requiredHoursOnDay('m1', day, T)).toEqual({ requiredHours: 4, halfDayOnly: true });
  });

  it('TC-WFH-DAY-004 @regression both halves → full day', async () => {
    found([{ isHalfDay: true, halfDayPeriod: 'morning' }, { isHalfDay: true, halfDayPeriod: 'afternoon' }]);
    expect(await requiredHoursOnDay('m1', day, T)).toMatchObject({ requiredHours: 8, halfDayOnly: false });
  });
});

describe('services/wfhDay — markTodayAsWfh', () => {
  const day = (offset: number) => new Date(todayISTDate().getTime() + offset * 86400000);
  const update = Attendance.updateMany as jest.Mock;
  beforeEach(() => { update.mockReset(); update.mockResolvedValue({ modifiedCount: 2 }); });

  it('TC-WFH-DAY-005 @smoke switches people who already checked in today as "present" to WFH, and says how many', async () => {
    expect(await markTodayAsWfh(['m1', 'm2'], day(0), day(0))).toBe(2);
    expect(update).toHaveBeenCalledTimes(1);
    const [filter, change] = update.mock.calls[0];
    expect(filter).toEqual({ teamMemberId: { $in: ['m1', 'm2'] }, date: todayISTDate(), status: 'present' });
    expect(change).toEqual({ $set: { status: 'wfh' } });
  });

  it('TC-WFH-DAY-006 @smoke it only ever touches a day that is "present" — never one already WFH or anything else', async () => {
    await markTodayAsWfh(['m1'], day(0), day(0));
    expect(update.mock.calls[0][0].status).toBe('present');
  });

  it.each([[-3, 0], [0, 4], [-2, 2], [0, 0]])('TC-WFH-DAY-007 @smoke a range from %p to +%p days that covers today counts (both ends inclusive)', async (a, b) => {
    await markTodayAsWfh(['m1'], day(a), day(b));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each([[-5, -1], [1, 4]])('TC-WFH-DAY-008 @smoke a range that does NOT cover today (%p…%p days) changes nothing', async (a, b) => {
    expect(await markTodayAsWfh(['m1'], day(a), day(b))).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('TC-WFH-DAY-009 @regression nobody to update → no database call', async () => {
    expect(await markTodayAsWfh([], day(0), day(0))).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('TC-WFH-DAY-010 @regression a result without a count reads as zero', async () => {
    update.mockResolvedValue({});
    expect(await markTodayAsWfh(['m1'], day(0), day(0))).toBe(0);
  });
});

