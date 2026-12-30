/**
 * services/holidayService.ts › reconcileLeaveForHoliday — a holiday that is added/removed re-counts existing
 * leave, each request by its OWNER's shift.
 *
 * Before: it gave up at once if the date was a day off for the WORKSPACE default (e.g. a Saturday), so a Saturday
 * holiday never gave a day back to anyone on a Mon–Sat shift — for whom that Saturday really was a working day.
 * Models are mocked; the counting is the real code.
 */
const mockOff = jest.fn();
jest.mock('../../../src/services/weeklyOff', () => ({ getWeeklyOffDaysForMemberIds: (...a: any[]) => mockOff(...a) }));
jest.mock('../../../src/services/notificationService', () => ({ createActivityNotification: jest.fn() }));
jest.mock('../../../src/services/autoDeductions', () => ({ reverseDeductions: jest.fn() })); // covered in leaveDeductions.test.ts
jest.mock('../../../src/models/Holiday', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/LeaveRequest', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/LeaveBalance', () => ({ __esModule: true, default: { findOne: jest.fn() } }));

import Holiday from '../../../src/models/Holiday';
import LeaveRequest from '../../../src/models/LeaveRequest';
import LeaveBalance from '../../../src/models/LeaveBalance';
import { createActivityNotification } from '../../../src/services/notificationService';
import { startOfISTDay } from '../../../src/utils/istDate';
import { reconcileLeaveForHoliday } from '../../../src/services/holidayService';

const M = (x: any) => x as jest.Mock;
const W = '000000000000000000000100';
// 2099: Mon 2 · Tue 3 · Wed 4 · Thu 5 · Fri 6 · Sat 7 · Sun 8 · Mon 9
const day = (k: string) => startOfISTDay(new Date(k));
const DEFAULT_OFF = [0, 6];
const SIX_DAY_OFF = [0];
const SEVEN_DAY_OFF: number[] = [];

let balance: any;
const lr = (over: any = {}) => ({
  _id: `r-${over.requestedBy ?? 'A'}`, requestedBy: 'A', status: 'approved', isHalfDay: false, isLWP: false, leaveTypeId: 't1',
  startDate: day('2099-03-06'), endDate: day('2099-03-09'), totalDays: 3, reviewNote: '',
  save: jest.fn().mockResolvedValue(undefined), ...over,
});

function setup(opts: { requests: any[]; offs?: Record<string, number[]>; holidayRows?: Array<{ dateKey: string; name: string }> }) {
  mockOff.mockReset();
  mockOff.mockImplementation(async (_w: string, ids: unknown[]) => ({
    defaultOff: DEFAULT_OFF,
    byMember: new Map([...new Set(ids.map(String))].map((id) => [id, opts.offs?.[id] ?? DEFAULT_OFF])),
  }));
  M(LeaveRequest.find).mockResolvedValue(opts.requests);
  M(Holiday.find).mockReturnValue({ select: () => ({ lean: async () => opts.holidayRows ?? [] }) });
  balance = { used: 5, save: jest.fn().mockResolvedValue(undefined) };
  M(LeaveBalance.findOne).mockResolvedValue(balance);
  M(createActivityNotification).mockReset();
  M(createActivityNotification).mockResolvedValue(undefined);
}
const reconcile = (dateKey: string, mode: 'added' | 'removed') =>
  reconcileLeaveForHoliday({ workspaceId: W, dateKey, holidayName: 'Local festival', mode });
const SAT_HOLIDAY = [{ dateKey: '2099-03-07', name: 'Local festival' }];

describe('reconcileLeaveForHoliday — a holiday on the workspace\'s weekend', () => {
  it('TC-LV-SH-030 @smoke a Saturday holiday gives a day back to someone on a Mon–Sat shift…', async () => {
    const a = lr({ requestedBy: 'A' }); // Fri → Mon, 3 days on their shift
    setup({ requests: [a], offs: { A: SIX_DAY_OFF }, holidayRows: SAT_HOLIDAY });
    const out = await reconcile('2099-03-07', 'added');
    expect(a.totalDays).toBe(2);               // Fri + Mon — Saturday is now a holiday
    expect(a.save).toHaveBeenCalled();
    expect(balance.used).toBe(4);              // one day handed back
    expect(out).toEqual({ adjusted: 1, cancelled: 0, refundedDays: 1 });
  });

  it('TC-LV-SH-031 @smoke …and changes nothing for someone on the default shift, for whom Saturday was never counted', async () => {
    const b = lr({ requestedBy: 'B', totalDays: 2 }); // Fri + Mon
    setup({ requests: [b], holidayRows: SAT_HOLIDAY });
    const out = await reconcile('2099-03-07', 'added');
    expect(b.totalDays).toBe(2);
    expect(b.save).not.toHaveBeenCalled();
    expect(createActivityNotification).not.toHaveBeenCalled();
    expect(balance.used).toBe(5);
    expect(out).toEqual({ adjusted: 0, cancelled: 0, refundedDays: 0 });
  });

  it('TC-LV-SH-032 @smoke both people together: only the one who really worked that day is adjusted and told', async () => {
    const a = lr({ requestedBy: 'A' });
    const b = lr({ requestedBy: 'B', totalDays: 2 });
    setup({ requests: [a, b], offs: { A: SIX_DAY_OFF }, holidayRows: SAT_HOLIDAY });
    const out = await reconcile('2099-03-07', 'added');
    expect([a.save, b.save].map((f) => f.mock.calls.length)).toEqual([1, 0]);
    expect(createActivityNotification).toHaveBeenCalledTimes(1);
    expect(M(createActivityNotification).mock.calls[0][0]).toMatchObject({ baseRecipientIds: ['A'], event: 'holiday_adjusted' });
    expect(M(createActivityNotification).mock.calls[0][0].message).toContain('your leave is now 2 day(s) instead of 3');
    expect(out.adjusted).toBe(1);
  });

  it('TC-LV-SH-033 @smoke a Sunday holiday adjusts someone on a 7-day shift, not the others', async () => {
    const seven = lr({ requestedBy: 'S', totalDays: 4 }); // Fri Sat Sun Mon
    const six = lr({ requestedBy: 'A', totalDays: 3 });   // Fri Sat Mon (Sunday is off for them)
    setup({ requests: [seven, six], offs: { S: SEVEN_DAY_OFF, A: SIX_DAY_OFF }, holidayRows: [{ dateKey: '2099-03-08', name: 'Sunday festival' }] });
    await reconcile('2099-03-08', 'added');
    expect(seven.totalDays).toBe(3);
    expect(six.save).not.toHaveBeenCalled();
  });

  it('TC-LV-SH-034 @smoke a request that was ONLY that Saturday is cancelled and fully refunded', async () => {
    const only = lr({ requestedBy: 'A', startDate: day('2099-03-07'), endDate: day('2099-03-07'), totalDays: 1 });
    setup({ requests: [only], offs: { A: SIX_DAY_OFF }, holidayRows: SAT_HOLIDAY });
    const out = await reconcile('2099-03-07', 'added');
    expect(only.status).toBe('cancelled');
    expect(only.reviewNote).toContain('Cancelled automatically: Local festival is a holiday.');
    expect(balance.used).toBe(4);
    expect(out).toEqual({ adjusted: 0, cancelled: 1, refundedDays: 1 });
  });

  it('TC-LV-SH-035 @regression an unpaid (LWP) request is adjusted but nothing is refunded', async () => {
    const lwp = lr({ requestedBy: 'A', isLWP: true, leaveTypeId: null });
    setup({ requests: [lwp], offs: { A: SIX_DAY_OFF }, holidayRows: SAT_HOLIDAY });
    const out = await reconcile('2099-03-07', 'added');
    expect(lwp.totalDays).toBe(2);
    expect(LeaveBalance.findOne).not.toHaveBeenCalled();
    expect(out.refundedDays).toBe(0);
  });
});

describe('reconcileLeaveForHoliday — ordinary weekday holidays and removals', () => {
  it('TC-LV-SH-036 @smoke a Wednesday holiday adjusts everyone whose leave spans it, whatever their shift', async () => {
    const mk = (who: string) => lr({ requestedBy: who, startDate: day('2099-03-02'), endDate: day('2099-03-06'), totalDays: 5 });
    const a = mk('A'), b = mk('B');
    setup({ requests: [a, b], offs: { A: SIX_DAY_OFF }, holidayRows: [{ dateKey: '2099-03-04', name: 'Midweek' }] });
    const out = await reconcile('2099-03-04', 'added');
    expect([a.totalDays, b.totalDays]).toEqual([4, 4]);
    expect(out.adjusted).toBe(2);
    expect(balance.used).toBe(3); // two refunds of 1
  });

  it('TC-LV-SH-037 @smoke removing the Saturday holiday puts a PENDING request\'s day back, for the 6-day person only', async () => {
    const a = lr({ requestedBy: 'A', status: 'pending', totalDays: 2 });
    const b = lr({ requestedBy: 'B', status: 'pending', totalDays: 2 });
    setup({ requests: [a, b], offs: { A: SIX_DAY_OFF }, holidayRows: [] }); // the holiday is gone
    const out = await reconcile('2099-03-07', 'removed');
    expect(a.totalDays).toBe(3);               // Saturday counts for them again
    expect(b.totalDays).toBe(2);               // never counted for them
    expect(out).toEqual({ adjusted: 1, cancelled: 0, refundedDays: 0 });
    expect(LeaveBalance.findOne).not.toHaveBeenCalled(); // nothing is charged until approval
  });

  it('TC-LV-SH-038 @regression the right requests are asked for: pending+approved when added, only pending when removed', async () => {
    setup({ requests: [], holidayRows: SAT_HOLIDAY });
    await reconcile('2099-03-07', 'added');
    expect(M(LeaveRequest.find).mock.calls[0][0].status).toEqual({ $in: ['pending', 'approved'] });
    await reconcile('2099-03-07', 'removed');
    expect(M(LeaveRequest.find).mock.calls[1][0].status).toEqual({ $in: ['pending'] });
  });

  it('TC-LV-SH-039 @regression the shifts looked up are those of the people whose requests span the date', async () => {
    setup({ requests: [lr({ requestedBy: 'A' }), lr({ requestedBy: 'B' })], holidayRows: SAT_HOLIDAY });
    await reconcile('2099-03-07', 'added');
    expect(mockOff).toHaveBeenCalledTimes(1);
    expect(mockOff).toHaveBeenCalledWith(W, ['A', 'B']);
  });

  it('TC-LV-SH-040 @regression nobody on leave that day → nothing happens and nobody is notified', async () => {
    setup({ requests: [], holidayRows: SAT_HOLIDAY });
    expect(await reconcile('2099-03-07', 'added')).toEqual({ adjusted: 0, cancelled: 0, refundedDays: 0 });
    expect(createActivityNotification).not.toHaveBeenCalled();
  });

  it('TC-LV-SH-041 @regression a half-day request is 0.5, or 0 if its own day became a holiday — on any shift', async () => {
    const half = lr({ requestedBy: 'A', isHalfDay: true, totalDays: 0.5, startDate: day('2099-03-07'), endDate: day('2099-03-07') });
    setup({ requests: [half], offs: { A: SIX_DAY_OFF }, holidayRows: SAT_HOLIDAY });
    const out = await reconcile('2099-03-07', 'added');
    expect(half.status).toBe('cancelled');
    expect(out.cancelled).toBe(1);
  });
});
