/**
 * controllers/leave.ts — leave days are counted by each person's OWN shift.
 *
 * Before: every leave count used the workspace default's days off, so someone on a Mon–Sat shift (who works
 * Saturdays) was told a Saturday of leave "has no working days", and a Fri–Mon request cost 2 days instead of 3.
 * Models are mocked (no database); the day counting itself is the real code. The shift lookup is stubbed with a
 * per-person table so each test can say who is on which shift.
 */
import { Request, Response } from 'express';

const mockOff = jest.fn(); // (workspaceId, ids) → { defaultOff, byMember }
jest.mock('../../../src/services/weeklyOff', () => ({ getWeeklyOffDaysForMemberIds: (...a: any[]) => mockOff(...a) }));
jest.mock('../../../src/services/holidayService', () => ({
  ...jest.requireActual('../../../src/services/holidayService'),
  getHolidayMap: jest.fn(),
  getHolidayOn: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../../src/services/notificationService', () => ({ createActivityNotification: jest.fn() }));
jest.mock('../../../src/services/leaveBalanceService', () => ({ ensureBalancesForMember: jest.fn(), ensureBalancesForType: jest.fn() }));
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { findById: jest.fn(), findOne: jest.fn(), find: jest.fn() } }));
jest.mock('../../../src/models/LeaveRequest', () => ({ __esModule: true, default: { findOne: jest.fn(), find: jest.fn(), create: jest.fn() } }));
jest.mock('../../../src/models/LeaveBalance', () => ({ __esModule: true, default: { findOne: jest.fn(), find: jest.fn() } }));
jest.mock('../../../src/models/LeaveType', () => ({ __esModule: true, default: { find: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../../src/models/EarnedLeaveDeduction', () => ({ __esModule: true, default: { find: jest.fn() } }));

import User from '../../../src/models/User';
import TeamMember from '../../../src/models/TeamMember';
import LeaveRequest from '../../../src/models/LeaveRequest';
import LeaveBalance from '../../../src/models/LeaveBalance';
import LeaveType from '../../../src/models/LeaveType';
import EarnedLeaveDeduction from '../../../src/models/EarnedLeaveDeduction';
import { getHolidayMap } from '../../../src/services/holidayService';
import { createActivityNotification } from '../../../src/services/notificationService';
import { startOfISTDay } from '../../../src/utils/istDate';
import { submitLeaveRequest, getMemberLeaveDetail, getAllBalances } from '../../../src/controllers/leave';

const M = (x: any) => x as jest.Mock;
const OID = (n: number) => String(n).padStart(24, '0');
const W = OID(100);
const ME = OID(1);

// 2099: Fri 6 Mar, Sat 7 Mar, Sun 8 Mar, Mon 9 Mar
const FRI = '2099-03-06', SAT = '2099-03-07', SUN = '2099-03-08', MON = '2099-03-09';
const DEFAULT_OFF = [0, 6];       // workspace default: Sat + Sun off
const SIX_DAY_OFF = [0];          // works Mon–Sat
const SEVEN_DAY_OFF: number[] = []; // works every day
const day = (k: string) => startOfISTDay(new Date(k));

function mkRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response & { status: jest.Mock; json: jest.Mock };
}
const mkReq = (over: any = {}) => ({ body: {}, params: {}, query: {}, userId: ME, workspaceId: W, accountType: 'member', ...over } as unknown as Request);

/** Who is on which shift: `offs` maps member id → days off; anyone not listed follows the default. */
function shifts(offs: Record<string, number[]> = {}) {
  mockOff.mockReset();
  mockOff.mockImplementation(async (_w: string, ids: unknown[]) => ({
    defaultOff: DEFAULT_OFF,
    byMember: new Map([...new Set(ids.map(String))].map((id) => [id, offs[id] ?? DEFAULT_OFF])),
  }));
}

// ───────────────────────────── applying for leave ─────────────────────────────
function setupApply(opts: { balance?: any; holidays?: Map<string, { name: string }> } = {}) {
  M(User.findById).mockReturnValue({ select: jest.fn().mockResolvedValue({ attendanceSettings: { minimumHalfDayHours: 4 } }) });
  M(getHolidayMap).mockResolvedValue(opts.holidays ?? new Map());
  M(LeaveRequest.findOne).mockResolvedValue(null);
  M(LeaveType.findOne).mockResolvedValue({ _id: OID(7), name: 'Privilege Leave', creditMode: 'yearly' });
  M(TeamMember.findById).mockResolvedValue({ reportingManager: OID(50), reportingManagerModel: 'TeamMember' });
  M(LeaveBalance.findOne).mockResolvedValue(opts.balance ?? { allocated: 12, carriedOver: 0, used: 0 });
  M(LeaveRequest.create).mockImplementation(async (d: any) => ({ _id: 'lr1', ...d, populate: async function () { return this; } }));
  M(createActivityNotification).mockClear();
  M(LeaveRequest.create).mockClear();
}
const apply = async (body: any) => {
  const res = mkRes();
  await submitLeaveRequest(mkReq({ body: { leaveTypeId: OID(7), reason: 'x', ...body } }), res);
  return res;
};
const created = () => M(LeaveRequest.create).mock.calls[0][0];

describe('leave — applying: days are counted by the APPLICANT\'s shift', () => {
  it('TC-LV-SH-010 @smoke someone on a Mon–Sat shift can take a Saturday as leave: one working day', async () => {
    shifts({ [ME]: SIX_DAY_OFF });
    setupApply();
    const res = await apply({ startDate: SAT, endDate: SAT });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(created().totalDays).toBe(1);
  });

  it('TC-LV-SH-011 @smoke the same Saturday for someone on the default Mon–Fri is still "no working days"', async () => {
    shifts({});
    setupApply();
    const res = await apply({ startDate: SAT, endDate: SAT });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Selected date range has no working days' });
    expect(LeaveRequest.create).not.toHaveBeenCalled();
  });

  it('TC-LV-SH-012 @smoke Fri → Mon costs 3 days on a 6-day shift, 2 on the default, 4 on a 7-day shift', async () => {
    for (const [off, expected] of [[SIX_DAY_OFF, 3], [DEFAULT_OFF, 2], [SEVEN_DAY_OFF, 4]] as const) {
      shifts({ [ME]: [...off] });
      setupApply();
      const res = await apply({ startDate: FRI, endDate: MON });
      expect(res.status).toHaveBeenCalledWith(201);
      expect(created().totalDays).toBe(expected);
    }
  });

  it('TC-LV-SH-013 @smoke the balance check uses THEIR days: 3 days needs 3 available, not 2', async () => {
    shifts({ [ME]: SIX_DAY_OFF });
    setupApply({ balance: { allocated: 2.5, carriedOver: 0, used: 0 } });
    let res = await apply({ startDate: FRI, endDate: MON }); // 3 days > 2.5
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Insufficient balance. Available: 2.5 day(s). Consider applying for Leave Without Pay.' });

    shifts({});                                              // default shift: the same dates are only 2 days
    setupApply({ balance: { allocated: 2.5, carriedOver: 0, used: 0 } });
    res = await apply({ startDate: FRI, endDate: MON });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('TC-LV-SH-014 @smoke a holiday still takes a day out, whatever the shift (Sat holiday for a 6-day person: Fri, Mon = 2)', async () => {
    shifts({ [ME]: SIX_DAY_OFF });
    setupApply({ holidays: new Map([[SAT, { name: 'Local festival' }]]) });
    await apply({ startDate: FRI, endDate: MON });
    expect(created().totalDays).toBe(2);
  });

  it('TC-LV-SH-015 @regression leave without pay is counted by the shift too', async () => {
    shifts({ [ME]: SIX_DAY_OFF });
    setupApply();
    const res = await apply({ isLWP: true, leaveTypeId: undefined, startDate: SAT, endDate: SAT });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(created()).toMatchObject({ isLWP: true, totalDays: 1 });
  });

  it('TC-LV-SH-016 @smoke the manager is told the number of days THIS person is taking', async () => {
    shifts({ [ME]: SIX_DAY_OFF });
    setupApply();
    await apply({ startDate: FRI, endDate: MON });
    expect(M(createActivityNotification).mock.calls[0][0].message).toBe('A leave request for 3 day(s) needs your review');
  });

  it('TC-LV-SH-017 @regression the lookup is for the applicant, in this workspace', async () => {
    shifts({});
    setupApply();
    await apply({ startDate: FRI, endDate: MON });
    expect(mockOff).toHaveBeenCalledWith(W, [ME]);
  });

  it('TC-LV-SH-018 @regression a half-day is half a day on any shift — that rule is unchanged', async () => {
    for (const off of [SIX_DAY_OFF, DEFAULT_OFF]) {
      shifts({ [ME]: [...off] });
      setupApply();
      const res = await apply({ startDate: FRI, endDate: FRI, isHalfDay: true, halfDayPeriod: 'morning' });
      expect(res.status).toHaveBeenCalledWith(201);
      expect(created().totalDays).toBe(0.5);
    }
  });

  it('TC-LV-SH-019 @regression a range that is only days off AND a holiday keeps the clearer holiday wording', async () => {
    shifts({});
    setupApply({ holidays: new Map([['2099-03-04', { name: 'Holi' }]]) });
    const res = await apply({ startDate: SAT, endDate: SUN });
    expect(res.json).toHaveBeenCalledWith({ message: 'Selected date range has no working days — it only covers weekly offs and holidays' });
  });
});

// ───────────────────────────── one person's history ─────────────────────────────
describe('leave — a member\'s history counts their request by their own shift', () => {
  const approvedFriToMon = () => ({ _id: 'r1', status: 'approved', isLWP: false, leaveTypeId: { _id: 't1' }, isHalfDay: false, startDate: day(FRI), endDate: day(MON) });

  async function detail(offOfMember: number[]) {
    shifts({ [ME]: offOfMember });
    M(TeamMember.findOne).mockReturnValue({ select: () => ({ populate: async () => ({ _id: ME, name: 'Ravi' }) }) });
    M(getHolidayMap).mockResolvedValue(new Map());
    const chain = (rows: any[]) => { const c: any = { populate: () => c, sort: () => c, lean: async () => rows }; return c; };
    M(LeaveRequest.find).mockReturnValue(chain([approvedFriToMon()]));
    M(EarnedLeaveDeduction.find).mockReturnValue(chain([]));
    const res = mkRes();
    await getMemberLeaveDetail(mkReq({ params: { memberId: ME }, query: { from: '2099-03-01', to: '2099-03-31' } }), res);
    return res.json.mock.calls[0][0];
  }

  it('TC-LV-SH-020 @smoke on a 6-day shift the Saturday is one of the days — 3 days, listed by date', async () => {
    const out = await detail(SIX_DAY_OFF);
    expect(out.requests[0].daysInWindow).toBe(3);
    expect(out.requests[0].dates).toEqual([FRI, SAT, MON]);
    expect(out.summary.approvedDays).toBe(3);
  });

  it('TC-LV-SH-021 @smoke on the default shift it is 2 days (Fri, Mon)', async () => {
    const out = await detail(DEFAULT_OFF);
    expect(out.requests[0].daysInWindow).toBe(2);
    expect(out.requests[0].dates).toEqual([FRI, MON]);
  });

  it('TC-LV-SH-022 @regression the lookup is for THIS member', async () => {
    await detail(SIX_DAY_OFF);
    expect(mockOff).toHaveBeenCalledWith(W, [ME]);
  });
});

// ───────────────────────────── used in a period (admin balances) ─────────────────────────────
describe('leave — "used in period" counts every requester by their own shift', () => {
  const A = OID(11), B = OID(12); // A works Mon–Sat, B is on the default
  const req = (who: string) => ({ requestedBy: who, leaveTypeId: 't1', isLWP: false, isHalfDay: false, startDate: day(FRI), endDate: day(MON) });

  async function balances() {
    shifts({ [A]: SIX_DAY_OFF });
    M(getHolidayMap).mockResolvedValue(new Map());
    const rows = [req(A), req(B)];
    M(LeaveRequest.find).mockReturnValue({ select: async () => rows });
    M(EarnedLeaveDeduction.find).mockReturnValue({ select: async () => [] });
    M(LeaveBalance.find).mockResolvedValue([]);
    M(LeaveType.find).mockReturnValue({ sort: async () => [{ _id: 't1', name: 'Casual', color: '#000', isActive: true }] });
    const sortable = (v: any[]) => { const c: any = { select: () => c, populate: () => c, sort: async () => v }; return c; };
    M(TeamMember.find).mockReturnValue(sortable([{ _id: A, name: 'Ada' }, { _id: B, name: 'Bo' }]));
    const res = mkRes();
    await getAllBalances(mkReq({ query: { from: '2099-03-01', to: '2099-03-31', year: '2099' } }), res);
    return res.json.mock.calls[0][0];
  }
  const used = (out: any, id: string) => out.members.find((m: any) => String(m.member._id) === id).totals.usedInPeriod;

  it('TC-LV-SH-023 @smoke the same Fri → Mon leave counts 3 for the 6-day person and 2 for the default one', async () => {
    const out = await balances();
    expect(used(out, A)).toBe(3);
    expect(used(out, B)).toBe(2);
    expect(out.summary.totalDaysUsedInPeriod).toBe(5);
  });

  it('TC-LV-SH-024 @regression their shifts are looked up in one go, for the people who made the requests', async () => {
    await balances();
    expect(mockOff).toHaveBeenCalledTimes(1);
    expect(mockOff.mock.calls[0][0]).toBe(W);
    expect(mockOff.mock.calls[0][1]).toEqual([A, B]);
  });
});
