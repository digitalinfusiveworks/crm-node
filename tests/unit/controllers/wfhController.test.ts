/**
 * controllers/wfh.ts — half-day requests, per-person limits and the limits endpoints.
 * Models are mocked, so no database is needed (the Mongo-backed journeys live in
 * tests/integration/attendance.test.ts).
 */
import { Request, Response } from 'express';

jest.mock('../../../src/models/WFHRequest', () => ({ __esModule: true, default: { find: jest.fn(), create: jest.fn(), insertMany: jest.fn(), findById: jest.fn(), updateOne: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../../src/models/LeaveRequest', () => ({ __esModule: true, default: { findOne: jest.fn().mockResolvedValue(null) } }));
jest.mock('../../../src/models/Attendance', () => ({ __esModule: true, default: { updateMany: jest.fn() } }));
jest.mock('../../../src/models/Shift', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { findById: jest.fn(), find: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../../src/services/notificationService', () => ({ createActivityNotification: jest.fn() }));
jest.mock('../../../src/controllers/shift', () => ({ getWorkspaceWeeklyOffDays: jest.fn().mockResolvedValue([0, 6]) }));
// keep the real date-key helpers; only the database read is replaced
jest.mock('../../../src/services/holidayService', () => ({
  ...jest.requireActual('../../../src/services/holidayService'),
  getHolidayMap: jest.fn().mockResolvedValue(new Map()),
}));
jest.mock('../../../src/controllers/leave', () => ({ countWorkingDays: jest.fn() }));
jest.mock('../../../src/services/autoDeductions', () => ({ recheckAfterWfh: jest.fn() })); // covered in leaveDeductions.test.ts

import WFHRequest from '../../../src/models/WFHRequest';
import TeamMember from '../../../src/models/TeamMember';
import User from '../../../src/models/User';
import Attendance from '../../../src/models/Attendance';
import Shift from '../../../src/models/Shift';
import { countWorkingDays as realCountWorkingDays } from '../../../src/utils/workingDays';
import { createActivityNotification } from '../../../src/services/notificationService';
import { getHolidayMap } from '../../../src/services/holidayService';
import { countWorkingDays } from '../../../src/controllers/leave';
import { startOfISTDay, todayISTDate, istDateKey } from '../../../src/utils/istDate';
import {
  submitWFHRequest, getWFHSettings, getWFHLimits, setMemberWFHLimit, assignWFH, getWFHCalendar, approveWFHRequest,
} from '../../../src/controllers/wfh';

const M = (x: any) => x as jest.Mock;
const DAY = '2099-03-02'; // far future, so "not in the past" always holds
// The controller stores IST day-start instants; existing requests in the DB look exactly like this.
const DAY_START = startOfISTDay(new Date(DAY));
const stored = (isHalfDay: boolean, halfDayPeriod: 'morning' | 'afternoon' | null) =>
  ({ startDate: DAY_START, endDate: DAY_START, isHalfDay, halfDayPeriod });

function mkRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response & { status: jest.Mock; json: jest.Mock };
}
const mkReq = (body: any = {}, extra: any = {}) =>
  ({ body, params: {}, query: {}, userId: 'm1', workspaceId: 'w1', accountType: 'member', ...extra } as unknown as Request);

function setup(opts: { workspaceMax?: number; memberOverride?: number | null; working?: number; existing?: any[]; enabled?: boolean; shiftId?: string | null } = {}) {
  M(User.findById).mockReturnValue({
    select: jest.fn().mockResolvedValue({ wfhSettings: { enabled: opts.enabled ?? true, maxDaysPerRequest: opts.workspaceMax ?? 2 } }),
  });
  M(TeamMember.findById).mockResolvedValue({
    _id: 'm1', reportingManager: null, reportingManagerModel: null,
    wfhMaxDaysPerRequest: opts.memberOverride ?? null,
    shiftId: opts.shiftId ?? null,
  });
  M(Shift.find).mockReset();
  M(Shift.find).mockReturnValue({ select: () => ({ lean: async () => [] }) });
  M(countWorkingDays).mockReturnValue(opts.working ?? 1);
  M(getHolidayMap).mockResolvedValue(new Map()); // no holiday carried over from an earlier test
  M(WFHRequest.find).mockResolvedValue(opts.existing ?? []);
  M(WFHRequest.create).mockImplementation(async (d: any) => ({ _id: 'r1', ...d }));
}

const submit = async (body: any) => { const res = mkRes(); await submitWFHRequest(mkReq(body), res); return res; };

describe('wfh — half-day requests', () => {
  it('TC-WFH-H01 @smoke an AFTERNOON half-day for today is accepted with no hours-worked prerequisite', async () => {
    setup();
    const res = await submit({ startDate: DAY, isHalfDay: true, halfDayPeriod: 'afternoon', reason: 'Plumber' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(M(WFHRequest.create).mock.calls[0][0]).toMatchObject({
      isHalfDay: true, halfDayPeriod: 'afternoon', totalDays: 0.5, startDate: expect.any(Date), status: 'pending',
    });
    // No attendance / check-in lookup is involved for WFH (the leave-only "work N hours first" rule).
    expect(M(createActivityNotification).mock.calls[0][0].message).toContain('half-day (afternoon)');
  });

  it('TC-WFH-H02 @smoke a MORNING half-day is accepted and counts 0.5 even when the range helper says 1', async () => {
    setup({ working: 1 });
    const res = await submit({ startDate: DAY, endDate: DAY, isHalfDay: true, halfDayPeriod: 'morning', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(M(WFHRequest.create).mock.calls[0][0]).toMatchObject({ halfDayPeriod: 'morning', totalDays: 0.5 });
  });

  it('TC-WFH-H03 @regression a half-day needs a period', async () => {
    setup();
    const res = await submit({ startDate: DAY, isHalfDay: true, reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'halfDayPeriod must be "morning" or "afternoon" for a half-day request' });
    expect(WFHRequest.create).not.toHaveBeenCalled();
  });

  it('TC-WFH-H04 @regression a half-day must be a single day', async () => {
    setup();
    const res = await submit({ startDate: DAY, endDate: '2099-03-03', isHalfDay: true, halfDayPeriod: 'morning', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'A half-day request must be on a single day (startDate === endDate)' });
  });

  it('TC-WFH-H05 @regression a half-day on a weekend/holiday is refused like any other non-working day', async () => {
    setup({ working: 0 });
    const res = await submit({ startDate: DAY, isHalfDay: true, halfDayPeriod: 'morning', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Selected date range has no working days' });
  });

  it('TC-WFH-H06 @smoke morning + afternoon on the same day are both allowed', async () => {
    setup({ existing: [stored(true, 'afternoon')] });
    const res = await submit({ startDate: DAY, isHalfDay: true, halfDayPeriod: 'morning', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('TC-WFH-H07 @smoke the same half twice is a 409', async () => {
    setup({ existing: [stored(true, 'morning')] });
    const res = await submit({ startDate: DAY, isHalfDay: true, halfDayPeriod: 'morning', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('TC-WFH-H08 @regression a half-day over an existing full-day request is a 409', async () => {
    setup({ existing: [stored(false, null)] });
    const res = await submit({ startDate: DAY, isHalfDay: true, halfDayPeriod: 'afternoon', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('TC-WFH-H09 @regression a normal request keeps its whole-day shape', async () => {
    setup({ working: 2, workspaceMax: 5 });
    const res = await submit({ startDate: DAY, endDate: '2099-03-03', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(M(WFHRequest.create).mock.calls[0][0]).toMatchObject({ isHalfDay: false, halfDayPeriod: null, totalDays: 2 });
  });

  it('TC-WFH-H10 @regression the original "all fields required" message is unchanged for full-day requests', async () => {
    setup();
    const res = await submit({ startDate: DAY, reason: 'x' }); // no endDate, not half-day
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'startDate, endDate and reason are required' });
  });
});

describe('wfh — per-person limits on submit', () => {
  it('TC-WFH-L01 @smoke the workspace default still applies when the person has no override', async () => {
    setup({ workspaceMax: 2, working: 3 });
    const res = await submit({ startDate: DAY, endDate: '2099-03-04', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      message: 'This request needs 3 days of WFH in March 2099, but your limit is 2 days per month',
    });
  });

  it('TC-WFH-L02 @smoke an admin-raised personal limit lets the same request through', async () => {
    setup({ workspaceMax: 2, memberOverride: 10, working: 3 });
    const res = await submit({ startDate: DAY, endDate: '2099-03-04', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('TC-WFH-L03 @regression a personal limit can be stricter than the default, and the message says whose limit it is', async () => {
    setup({ workspaceMax: 5, memberOverride: 1, working: 2 });
    const res = await submit({ startDate: DAY, endDate: '2099-03-03', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      message: 'This request needs 2 days of WFH in March 2099, but your limit is 1 day per month (limit set by your admin)',
    });
  });

  it('TC-WFH-L04 @regression a disabled workspace still blocks everyone, personal limit or not', async () => {
    setup({ enabled: false, memberOverride: 30 });
    const res = await submit({ startDate: DAY, endDate: DAY, reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Work From Home requests are not enabled for this workspace' });
  });
});

describe('wfh — settings read exposes the caller\'s own limit', () => {
  it('TC-WFH-L05 @smoke a member sees their personal limit; wfhSettings itself is unchanged', async () => {
    setup({ workspaceMax: 2 });
    M(TeamMember.findById).mockReturnValue({ select: jest.fn().mockResolvedValue({ wfhMaxDaysPerRequest: 8 }) });
    const res = mkRes();
    await getWFHSettings(mkReq(), res);
    expect(res.json).toHaveBeenCalledWith({
      wfhSettings: { enabled: true, maxDaysPerRequest: 2 },
      effectiveMaxDaysPerRequest: 8, effectiveMaxDaysPerMonth: 8, hasCustomLimit: true,
      monthlyUsage: expect.objectContaining({ used: 0, limit: 8, remaining: 8 }),
    });
  });

  it('TC-WFH-L06 @regression a member with no override sees the workspace default; an owner always does', async () => {
    setup({ workspaceMax: 2 });
    M(TeamMember.findById).mockReturnValue({ select: jest.fn().mockResolvedValue({ wfhMaxDaysPerRequest: null }) });
    let res = mkRes();
    await getWFHSettings(mkReq(), res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ effectiveMaxDaysPerRequest: 2, hasCustomLimit: false }));

    res = mkRes();
    await getWFHSettings(mkReq({}, { accountType: 'owner', userId: 'w1' }), res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ effectiveMaxDaysPerRequest: 2, hasCustomLimit: false }));
  });
});

describe('wfh — limits admin endpoints', () => {
  it('TC-WFH-L07 @smoke GET /wfh/limits lists members with custom vs default limits', async () => {
    setup({ workspaceMax: 2 });
    const chain = {
      select: jest.fn().mockReturnThis(), populate: jest.fn().mockReturnThis(),
      sort: jest.fn().mockResolvedValue([
        { _id: 'a', name: 'Anam', email: 'a@x.io', role: { name: 'Dev' }, wfhMaxDaysPerRequest: 6 },
        { _id: 'b', name: 'Bela', email: 'b@x.io', role: null, wfhMaxDaysPerRequest: null },
      ]),
    };
    M(TeamMember.find).mockReturnValue(chain);
    const res = mkRes();
    await getWFHLimits(mkReq({}, { accountType: 'owner' }), res);
    expect(res.json).toHaveBeenCalledWith({
      defaultMaxDaysPerRequest: 2,
      members: [
        { _id: 'a', name: 'Anam', email: 'a@x.io', roleName: 'Dev', customLimit: 6, effectiveLimit: 6 },
        { _id: 'b', name: 'Bela', email: 'b@x.io', roleName: null, customLimit: null, effectiveLimit: 2 },
      ],
    });
  });

  it('TC-WFH-L08 @smoke PUT sets a personal limit, scoped to the caller\'s workspace', async () => {
    setup({ workspaceMax: 2 });
    const doc: any = { _id: 'a', name: 'Anam', wfhMaxDaysPerRequest: null, save: jest.fn().mockResolvedValue(undefined) };
    M(TeamMember.findOne).mockResolvedValue(doc);
    const res = mkRes();
    await setMemberWFHLimit(mkReq({ maxDaysPerRequest: 7 }, { params: { memberId: 'a' } }), res);
    expect(M(TeamMember.findOne).mock.calls[0][0]).toMatchObject({ _id: 'a', invitedBy: 'w1' });
    expect(doc.wfhMaxDaysPerRequest).toBe(7);
    expect(doc.save).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      message: 'WFH limit updated', member: { _id: 'a', name: 'Anam', customLimit: 7, effectiveLimit: 7 },
    });
  });

  it('TC-WFH-L09 @smoke PUT null resets the person to the workspace default', async () => {
    setup({ workspaceMax: 2 });
    const doc: any = { _id: 'a', name: 'Anam', wfhMaxDaysPerRequest: 7, save: jest.fn().mockResolvedValue(undefined) };
    M(TeamMember.findOne).mockResolvedValue(doc);
    const res = mkRes();
    await setMemberWFHLimit(mkReq({ maxDaysPerRequest: null }, { params: { memberId: 'a' } }), res);
    expect(doc.wfhMaxDaysPerRequest).toBeNull();
    expect(res.json).toHaveBeenCalledWith({
      message: 'WFH limit reset to the workspace default', member: { _id: 'a', name: 'Anam', customLimit: null, effectiveLimit: 2 },
    });
  });

  it.each([[0], [366], [2.5], ['5'], [undefined]])('TC-WFH-L10 @regression PUT rejects %p with a 400 and saves nothing', async (bad) => {
    setup();
    const res = mkRes();
    await setMemberWFHLimit(mkReq({ maxDaysPerRequest: bad }, { params: { memberId: 'a' } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(TeamMember.findOne).not.toHaveBeenCalled();
  });

  it('TC-WFH-L11 @regression PUT for someone outside the workspace is a 404', async () => {
    setup();
    M(TeamMember.findOne).mockResolvedValue(null);
    const res = mkRes();
    await setMemberWFHLimit(mkReq({ maxDaysPerRequest: 4 }, { params: { memberId: 'zzz' } }), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

// ───────────────────────────── owner/admin: assign WFH ─────────────────────────────
const OID = (n: number) => String(n).padStart(24, '0'); // valid 24-hex ObjectId strings
const mkAssignReq = (body: any, extra: any = {}) =>
  ({ body, params: {}, query: {}, userId: OID(900), workspaceId: OID(100), accountType: 'owner', ...extra } as unknown as Request);

function setupAssign(opts: {
  members?: Array<{ _id: string; name: string }>;
  existing?: any[];
  working?: number;
  actorName?: string;
  workspaceMax?: number;
  enabled?: boolean;
} = {}) {
  const members = opts.members ?? [{ _id: OID(1), name: 'Ravi' }, { _id: OID(2), name: 'Zoe' }];
  // assign never reads the WFH settings, so these are deliberately hostile: if it did, the test would fail
  M(User.findById).mockReturnValue({ select: jest.fn().mockResolvedValue({ name: opts.actorName ?? 'Olive Owner', wfhSettings: { enabled: opts.enabled ?? false, maxDaysPerRequest: opts.workspaceMax ?? 1 } }) });
  M(TeamMember.findById).mockReturnValue({ select: jest.fn().mockResolvedValue({ name: 'Ada Admin' }) });
  // like the real lookup, only return the people whose ids were asked for
  M(TeamMember.find).mockImplementation((filter: any) => ({
    select: jest.fn().mockResolvedValue(members.filter((m) => !filter?._id?.$in || filter._id.$in.includes(m._id))),
  }));
  M(countWorkingDays).mockReturnValue(opts.working ?? 2);
  M(getHolidayMap).mockResolvedValue(new Map());
  M(WFHRequest.find).mockReturnValue({ select: jest.fn().mockResolvedValue(opts.existing ?? []) });
  M(WFHRequest.insertMany).mockImplementation(async (docs: any[]) => docs.map((d, i) => ({ _id: `req${i}`, ...d })));
  M(Attendance.updateMany).mockResolvedValue({ modifiedCount: 1 });
  M(createActivityNotification).mockClear();
  M(WFHRequest.insertMany).mockClear();
  M(Attendance.updateMany).mockClear();
}
const assign = async (body: any, extra: any = {}) => { const res = mkRes(); await assignWFH(mkAssignReq(body, extra), res); return res; };
const FUTURE = '2099-03-02';
const created = () => M(WFHRequest.insertMany).mock.calls[0][0];

describe('wfh assign — happy path', () => {
  it('TC-WFH-A01 @smoke creates one ALREADY-APPROVED request per person, recorded as assigned by the admin', async () => {
    setupAssign({ working: 2 });
    const res = await assign({ memberIds: [OID(1), OID(2)], startDate: FUTURE, endDate: '2099-03-03' });
    expect(res.status).toHaveBeenCalledWith(201);
    const docs = created();
    expect(docs).toHaveLength(2);
    expect(docs[0]).toMatchObject({
      workspaceId: OID(100), requestedBy: OID(1), totalDays: 2, isHalfDay: false, halfDayPeriod: null,
      status: 'approved', isAssigned: true, reviewerId: OID(900), reviewerModel: 'User',
      reason: 'Assigned by Olive Owner',
    });
    expect(docs[0].reviewedAt).toBeInstanceOf(Date);
    expect(docs[1].requestedBy).toBe(OID(2));
    const body = res.json.mock.calls[0][0];
    expect(body).toMatchObject({ message: 'WFH assigned to 2 people', totalDays: 2, startDate: FUTURE, endDate: '2099-03-03', skipped: [] });
    expect(body.assigned.map((a: any) => a.name)).toEqual(['Ravi', 'Zoe']);
  });

  it('TC-WFH-A02 @smoke one person reads "1 person"; endDate may be left out for a single day', async () => {
    setupAssign({ members: [{ _id: OID(1), name: 'Ravi' }], working: 1 });
    const res = await assign({ memberIds: [OID(1)], startDate: FUTURE });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0]).toMatchObject({ message: 'WFH assigned to 1 person', endDate: FUTURE });
    expect(created()[0].endDate).toEqual(created()[0].startDate);
  });

  it('TC-WFH-A03 @smoke an admin (a team member with Admin access) is recorded as a TeamMember reviewer, by name', async () => {
    setupAssign();
    await assign({ memberIds: [OID(1)], startDate: FUTURE }, { accountType: 'member', userId: OID(800) });
    expect(created()[0]).toMatchObject({ reviewerId: OID(800), reviewerModel: 'TeamMember', reason: 'Assigned by Ada Admin' });
  });

  it('TC-WFH-A04 @regression the admin\'s own note replaces the default, trimmed', async () => {
    setupAssign();
    await assign({ memberIds: [OID(1)], startDate: FUTURE, reason: '  Office is closed for renovation  ' });
    expect(created()[0].reason).toBe('Office is closed for renovation');
  });

  it('TC-WFH-A05 @smoke the per-request day limit does NOT apply to an admin, nor does the "WFH enabled" switch', async () => {
    setupAssign({ working: 10, workspaceMax: 2, enabled: false });
    const res = await assign({ memberIds: [OID(1)], startDate: FUTURE, endDate: '2099-03-13' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(created()[0].totalDays).toBe(10);
  });

  it('TC-WFH-A06 @regression weekly-off days and holidays are skipped: the stored days are the WORKING days', async () => {
    setupAssign({ working: 3 });
    const holidays = new Map([['2099-03-04', { name: 'Holi' }]]);
    M(getHolidayMap).mockResolvedValue(holidays);
    await assign({ memberIds: [OID(1)], startDate: FUTURE, endDate: '2099-03-06' });
    // countWorkingDays was given the same weekly-off days and holidays a member's request would be
    const calls = M(countWorkingDays).mock.calls;
    const [, , weeklyOff, passedHolidays] = calls[calls.length - 1];
    expect(weeklyOff).toEqual([0, 6]);
    expect(passedHolidays).toBe(holidays);
    expect(created()[0].totalDays).toBe(3);
  });

  it('TC-WFH-A07 @regression the same person listed twice is assigned once', async () => {
    setupAssign({ members: [{ _id: OID(1), name: 'Ravi' }] });
    await assign({ memberIds: [OID(1), OID(1), OID(1)], startDate: FUTURE });
    expect(created()).toHaveLength(1);
    expect(M(TeamMember.find).mock.calls[0][0]._id.$in).toEqual([OID(1)]);
  });

  it('TC-WFH-A08 @smoke only ACTIVE members of THIS workspace can be assigned (the lookup is scoped)', async () => {
    setupAssign();
    await assign({ memberIds: [OID(1)], startDate: FUTURE });
    expect(M(TeamMember.find).mock.calls[0][0]).toMatchObject({ invitedBy: OID(100), status: 'active', isDeleted: { $ne: true } });
  });
});

describe('wfh assign — half-day', () => {
  it('TC-WFH-A09 @smoke a half-day counts 0.5 and records the period', async () => {
    setupAssign({ working: 1 });
    const res = await assign({ memberIds: [OID(1)], startDate: FUTURE, isHalfDay: true, halfDayPeriod: 'afternoon' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(created()[0]).toMatchObject({ isHalfDay: true, halfDayPeriod: 'afternoon', totalDays: 0.5 });
    expect(M(createActivityNotification).mock.calls[0][0].message).toContain('half-day (afternoon)');
  });

  it('TC-WFH-A10 @regression a half-day needs a period and must be a single day', async () => {
    setupAssign();
    let res = await assign({ memberIds: [OID(1)], startDate: FUTURE, isHalfDay: true });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'halfDayPeriod must be "morning" or "afternoon" for a half-day assignment' });
    res = await assign({ memberIds: [OID(1)], startDate: FUTURE, endDate: '2099-03-03', isHalfDay: true, halfDayPeriod: 'morning' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'A half-day assignment must be on a single day (startDate === endDate)' });
    expect(WFHRequest.insertMany).not.toHaveBeenCalled();
  });

  it('TC-WFH-A11 @smoke a person with an afternoon half-day can still be given the morning, but not the same half twice', async () => {
    const day = holidayDay(FUTURE);
    const ravi = [{ _id: OID(1), name: 'Ravi' }];
    setupAssign({ members: ravi, existing: [{ requestedBy: OID(1), startDate: day, endDate: day, isHalfDay: true, halfDayPeriod: 'afternoon' }] });
    let res = await assign({ memberIds: [OID(1)], startDate: FUTURE, isHalfDay: true, halfDayPeriod: 'morning' });
    expect(res.status).toHaveBeenCalledWith(201);

    setupAssign({ members: ravi, existing: [{ requestedBy: OID(1), startDate: day, endDate: day, isHalfDay: true, halfDayPeriod: 'morning' }] });
    res = await assign({ memberIds: [OID(1)], startDate: FUTURE, isHalfDay: true, halfDayPeriod: 'morning' });
    expect(res.status).toHaveBeenCalledWith(409);
  });
});

// IST day-start for a YYYY-MM-DD key — what the controller stores, so fixtures look like real rows
import { holidayDateFromKey } from '../../../src/services/holidayService';
const holidayDay = (key: string) => holidayDateFromKey(key);

describe('wfh assign — people who are skipped', () => {
  it('TC-WFH-A12 @smoke someone who already has WFH on those days is skipped; everyone else is still assigned', async () => {
    const d1 = holidayDay(FUTURE), d2 = holidayDay('2099-03-03');
    setupAssign({ existing: [{ requestedBy: OID(2), startDate: d1, endDate: d2, isHalfDay: false, halfDayPeriod: null }] });
    const res = await assign({ memberIds: [OID(1), OID(2)], startDate: FUTURE, endDate: '2099-03-03' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(created().map((d: any) => d.requestedBy)).toEqual([OID(1)]);
    const body = res.json.mock.calls[0][0];
    expect(body.assigned.map((a: any) => a.name)).toEqual(['Ravi']);
    expect(body.skipped).toEqual([{ memberId: OID(2), name: 'Zoe', reason: 'Already has a WFH request on those dates' }]);
    expect(body.message).toBe('WFH assigned to 1 person');
  });

  it('TC-WFH-A13 @smoke a pending request also counts as a clash — an admin does not silently override it', async () => {
    const d = holidayDay(FUTURE);
    setupAssign({ members: [{ _id: OID(1), name: 'Ravi' }], existing: [{ requestedBy: OID(1), startDate: d, endDate: d, isHalfDay: false, halfDayPeriod: null, status: 'pending' }] });
    const res = await assign({ memberIds: [OID(1)], startDate: FUTURE });
    expect(res.status).toHaveBeenCalledWith(409);
    // the lookup asked for pending AND approved
    expect(M(WFHRequest.find).mock.calls[0][0].status).toEqual({ $in: ['pending', 'approved'] });
  });

  it('TC-WFH-A14 @regression an id that is not an active member of this workspace is reported, not assigned', async () => {
    setupAssign({ members: [{ _id: OID(1), name: 'Ravi' }] }); // OID(7) is not returned by the scoped lookup
    const res = await assign({ memberIds: [OID(1), OID(7)], startDate: FUTURE });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].skipped).toEqual([{ memberId: OID(7), name: null, reason: 'Not an active member of this workspace' }]);
    expect(created()).toHaveLength(1);
  });

  it('TC-WFH-A15 @smoke if NOBODY can be assigned it is a 409 that says why, and nothing is created', async () => {
    const d = holidayDay(FUTURE);
    setupAssign({ members: [{ _id: OID(1), name: 'Ravi' }], existing: [{ requestedBy: OID(1), startDate: d, endDate: d, isHalfDay: false, halfDayPeriod: null }] });
    const res = await assign({ memberIds: [OID(1), OID(7)], startDate: FUTURE });
    expect(res.status).toHaveBeenCalledWith(409);
    const body = res.json.mock.calls[0][0];
    expect(body).toMatchObject({ message: 'Nobody could be assigned', assigned: [] });
    expect(body.skipped).toHaveLength(2);
    expect(WFHRequest.insertMany).not.toHaveBeenCalled();
    expect(createActivityNotification).not.toHaveBeenCalled();
  });

  it('TC-WFH-A16 @regression when no id is a member at all the clash lookup is not even run', async () => {
    setupAssign({ members: [] });
    const res = await assign({ memberIds: [OID(7)], startDate: FUTURE });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(WFHRequest.find).not.toHaveBeenCalled();
  });
});

describe('wfh assign — validation', () => {
  const bad = async (body: any, message: string, status = 400) => {
    setupAssign();
    const res = await assign(body);
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledWith({ message });
    expect(WFHRequest.insertMany).not.toHaveBeenCalled();
  };

  it('TC-WFH-A17 @smoke needs at least one person', async () => {
    await bad({ startDate: FUTURE }, 'Select at least one person');
    await bad({ memberIds: [], startDate: FUTURE }, 'Select at least one person');
    await bad({ memberIds: 'abc', startDate: FUTURE }, 'Select at least one person');
  });

  it('TC-WFH-A18 @regression rejects a malformed member id and too many people', async () => {
    await bad({ memberIds: ['not-an-id'], startDate: FUTURE }, 'Invalid member id');
    await bad({ memberIds: Array.from({ length: 201 }, (_, i) => OID(i + 1)), startDate: FUTURE }, 'You can assign up to 200 people at once');
  });

  it.each([[undefined], ['tomorrow'], ['2099-13-45'], ['2099-3-2'], ['2099-02-31']])(
    'TC-WFH-A19 @regression rejects the start date %p', async (start) => {
      await bad({ memberIds: [OID(1)], startDate: start }, 'startDate and endDate must be dates in YYYY-MM-DD format');
    });

  it('TC-WFH-A20 @smoke refuses past dates, an end before the start, and a range with no working days', async () => {
    await bad({ memberIds: [OID(1)], startDate: '2000-01-01' }, 'WFH cannot be assigned for past dates');
    await bad({ memberIds: [OID(1)], startDate: '2099-03-05', endDate: '2099-03-02' }, 'endDate must be on or after startDate');
    setupAssign({ working: 0 });
    const res = await assign({ memberIds: [OID(1)], startDate: FUTURE, endDate: '2099-03-03' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Selected date range has no working days' });
  });

  it('TC-WFH-A21 @regression caps a single assignment at 366 days', async () => {
    await bad({ memberIds: [OID(1)], startDate: '2099-01-01', endDate: '2100-01-02' }, 'A single assignment can cover at most 366 days');
    setupAssign();
    const ok = await assign({ memberIds: [OID(1)], startDate: '2099-01-01', endDate: '2099-12-31' });
    expect(ok.status).toHaveBeenCalledWith(201);
  });
});

describe('wfh assign — attendance and notices', () => {
  const todayKey = () => istDateKey(new Date());

  it('TC-WFH-A22 @smoke someone who already checked in TODAY is switched from present to WFH', async () => {
    setupAssign();
    await assign({ memberIds: [OID(1), OID(2)], startDate: todayKey() });
    expect(M(Attendance.updateMany)).toHaveBeenCalledTimes(1);
    const [filter, update] = M(Attendance.updateMany).mock.calls[0];
    expect(filter.teamMemberId.$in).toEqual([OID(1), OID(2)]);
    expect(filter.status).toBe('present');            // never touches a day that is already WFH
    expect(filter.date).toEqual(todayISTDate());
    expect(update).toEqual({ $set: { status: 'wfh' } });
  });

  it('TC-WFH-A23 @smoke a range that does not include today leaves attendance alone', async () => {
    setupAssign();
    await assign({ memberIds: [OID(1)], startDate: FUTURE });
    expect(Attendance.updateMany).not.toHaveBeenCalled();
  });

  it('TC-WFH-A24 @regression if marking today fails the assignment still succeeds', async () => {
    setupAssign();
    M(Attendance.updateMany).mockRejectedValue(new Error('db down'));
    const res = await assign({ memberIds: [OID(1)], startDate: todayKey() });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('TC-WFH-A25 @smoke each assigned person gets an in-app notice (event "assigned", no email template), the skipped do not', async () => {
    const d = holidayDay(FUTURE);
    setupAssign({ existing: [{ requestedBy: OID(2), startDate: d, endDate: d, isHalfDay: false, halfDayPeriod: null }], working: 1 });
    await assign({ memberIds: [OID(1), OID(2)], startDate: FUTURE });
    expect(createActivityNotification).toHaveBeenCalledTimes(1);
    expect(M(createActivityNotification).mock.calls[0][0]).toMatchObject({
      workspaceId: OID(100), actorId: OID(900), baseRecipientIds: [OID(1)], module: 'wfhRequest', event: 'assigned',
      title: 'Work From Home assigned',
      message: `Olive Owner assigned you work from home for 1 day(s) (${FUTURE})`,
      entityId: 'req0', link: '/dashboard/wfh?openId=req0',
    });
  });

  it('TC-WFH-A26 @regression a failing notification never undoes the assignment', async () => {
    setupAssign();
    M(createActivityNotification).mockRejectedValue(new Error('push down'));
    const res = await assign({ memberIds: [OID(1)], startDate: FUTURE });
    expect(res.status).toHaveBeenCalledWith(201);
    M(createActivityNotification).mockReset();
  });

  it('TC-WFH-A27 @regression a multi-day notice names the whole range', async () => {
    setupAssign({ members: [{ _id: OID(1), name: 'Ravi' }], working: 2 });
    await assign({ memberIds: [OID(1)], startDate: FUTURE, endDate: '2099-03-03' });
    expect(M(createActivityNotification).mock.calls[0][0].message).toContain(`(${FUTURE} to 2099-03-03)`);
  });
});

const activeMembers = (rows: any[]) =>
  M(TeamMember.find).mockReturnValue({ select: () => ({ lean: async () => rows }) });

describe('wfh calendar — what the date picker needs', () => {
  const cal = async (query: any) => { const res = mkRes(); await getWFHCalendar(mkAssignReq({}, { query }), res); return res; };
  beforeEach(() => { activeMembers([]); M(Shift.find).mockReset(); M(Shift.find).mockReturnValue({ select: () => ({ lean: async () => [] }) }); });

  it('TC-WFH-C01 @smoke returns the weekly-off days, the holidays in date order, and the server\'s IST today', async () => {
    M(getHolidayMap).mockResolvedValue(new Map([['2026-12-25', { name: 'Christmas' }], ['2026-11-12', { name: 'Diwali' }]]));
    const res = await cal({ from: '2026-11-01', to: '2026-12-31' });
    expect(res.status).not.toHaveBeenCalled(); // plain 200
    expect(res.json).toHaveBeenCalledWith({
      today: istDateKey(new Date()),
      from: '2026-11-01', to: '2026-12-31',
      weeklyOffDays: [0, 6],
      memberWeeklyOff: {},
      holidays: [{ date: '2026-11-12', name: 'Diwali' }, { date: '2026-12-25', name: 'Christmas' }],
    });
    const hcalls = M(getHolidayMap).mock.calls;
    expect(hcalls[hcalls.length - 1][0]).toBe(OID(100)); // this workspace's holidays only
  });

  it('TC-WFH-C02 @regression an empty calendar is fine', async () => {
    M(getHolidayMap).mockResolvedValue(new Map());
    const res = await cal({ from: '2026-11-01', to: '2026-11-30' });
    expect(res.json.mock.calls[0][0].holidays).toEqual([]);
  });

  it.each([[{ from: '2026-11-01' }], [{ to: '2026-11-30' }], [{ from: 'x', to: 'y' }], [{ from: '2026-02-31', to: '2026-03-05' }]])(
    'TC-WFH-C03 @regression rejects bad dates %j', async (q) => {
      const res = await cal(q);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: 'from and to must be dates in YYYY-MM-DD format' });
    });

  it('TC-WFH-C04 @regression rejects a backwards range and one longer than 400 days', async () => {
    let res = await cal({ from: '2026-11-10', to: '2026-11-01' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'to must be on or after from' });
    res = await cal({ from: '2026-01-01', to: '2027-03-01' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Ask for at most 400 days at a time' });
    res = await cal({ from: '2026-01-01', to: '2027-02-04' }); // exactly 400 days
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe('wfh calendar — default window', () => {
  const cal = async (query: any = {}) => { const res = mkRes(); await getWFHCalendar(mkAssignReq({}, { query }), res); return res; };
  beforeEach(() => { activeMembers([]); M(Shift.find).mockReset(); M(Shift.find).mockReturnValue({ select: () => ({ lean: async () => [] }) }); });

  it('TC-WFH-C05 @smoke with no dates it covers this IST month through twelve months ahead, and says so', async () => {
    M(getHolidayMap).mockResolvedValue(new Map());
    const res = await cal();
    const body = res.json.mock.calls[0][0];
    const [y, m] = body.today.split('-').map(Number);
    expect(body.from).toBe(`${y}-${String(m).padStart(2, '0')}-01`);
    const end = new Date(Date.UTC(y, m - 1 + 13, 0)).toISOString().slice(0, 10);
    expect(body.to).toBe(end);
    // that window is what the holiday lookup was asked about
    const asked = M(getHolidayMap).mock.calls[M(getHolidayMap).mock.calls.length - 1];
    expect(istDateKey(asked[1])).toBe(body.from);
    expect(istDateKey(asked[2])).toBe(body.to);
  });

  it('TC-WFH-C06 @regression the default window is always within the 400-day limit, in every month of the year', async () => {
    for (let month = 1; month <= 12; month++) {
      const from = Date.UTC(2026, month - 1, 1);
      const to = Date.UTC(2026, month - 1 + 13, 0);
      expect((to - from) / 86400000 + 1).toBeLessThanOrEqual(400);
    }
  });
});

// ───────────────────────────── approving: today's attendance follows ─────────────────────────────
describe('wfh approve — someone who already checked in today shows as WFH', () => {
  const todayKey = () => istDateKey(new Date());
  const OWNER = OID(100);

  function pendingRequest(startKey: string, endKey: string, over: any = {}) {
    const doc: any = {
      _id: OID(500), workspaceId: OID(100), requestedBy: OID(7), status: 'pending',
      startDate: holidayDateFromKey(startKey), endDate: holidayDateFromKey(endKey),
      totalDays: 1, isHalfDay: false, halfDayPeriod: null,
      reviewerId: OID(100), reviewerModel: 'User', ...over,
    };
    doc.save = jest.fn().mockResolvedValue(doc);
    doc.populate = jest.fn().mockResolvedValue(doc);
    M(WFHRequest.findById).mockResolvedValue(doc);
    M(Attendance.updateMany).mockReset();
    M(Attendance.updateMany).mockResolvedValue({ modifiedCount: 1 });
    M(createActivityNotification).mockReset();
    return doc;
  }
  const approve = async (extra: any = {}) => {
    const res = mkRes();
    await approveWFHRequest(mkReq({}, { params: { id: OID(500) }, userId: OWNER, workspaceId: OID(100), accountType: 'owner', ...extra }), res);
    return res;
  };

  it('TC-WFH-AP01 @smoke approving a request that covers TODAY switches their "present" day to WFH', async () => {
    const doc = pendingRequest(todayKey(), todayKey());
    const res = await approve();
    expect(doc.status).toBe('approved');
    expect(res.json.mock.calls[0][0].message).toBe('WFH request approved');
    const [filter, change] = M(Attendance.updateMany).mock.calls[0];
    expect(filter).toEqual({ teamMemberId: { $in: [OID(7)] }, date: todayISTDate(), status: 'present' });
    expect(change).toEqual({ $set: { status: 'wfh' } });
  });

  it('TC-WFH-AP02 @smoke a multi-day request that includes today counts too', async () => {
    pendingRequest(istDateKey(new Date(Date.now() - 86400000)), istDateKey(new Date(Date.now() + 2 * 86400000)));
    await approve();
    expect(Attendance.updateMany).toHaveBeenCalledTimes(1);
  });

  it('TC-WFH-AP03 @smoke a request for another day leaves today\'s attendance alone', async () => {
    pendingRequest('2099-03-02', '2099-03-03');
    const res = await approve();
    expect(res.json.mock.calls[0][0].message).toBe('WFH request approved');
    expect(Attendance.updateMany).not.toHaveBeenCalled();
  });

  it('TC-WFH-AP04 @regression a half-day request for today counts as well', async () => {
    pendingRequest(todayKey(), todayKey(), { isHalfDay: true, halfDayPeriod: 'afternoon', totalDays: 0.5 });
    await approve();
    expect(Attendance.updateMany).toHaveBeenCalledTimes(1);
  });

  it('TC-WFH-AP05 @smoke if marking attendance fails, the approval still goes through and is saved', async () => {
    const doc = pendingRequest(todayKey(), todayKey());
    M(Attendance.updateMany).mockRejectedValue(new Error('db hiccup'));
    const res = await approve();
    expect(doc.save).toHaveBeenCalled();
    expect(doc.status).toBe('approved');
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0].message).toBe('WFH request approved');
    expect(createActivityNotification).toHaveBeenCalled(); // and the person is still told
  });

  it('TC-WFH-AP06 @regression the attendance update happens only AFTER the approval is saved', async () => {
    const order: string[] = [];
    const doc = pendingRequest(todayKey(), todayKey());
    doc.save = jest.fn().mockImplementation(async () => { order.push('save'); return doc; });
    M(Attendance.updateMany).mockImplementation(async () => { order.push('attendance'); return { modifiedCount: 1 }; });
    await approve();
    expect(order).toEqual(['save', 'attendance']);
  });

  it('TC-WFH-AP07 @smoke an already-reviewed request is refused and attendance is not touched', async () => {
    pendingRequest(todayKey(), todayKey(), { status: 'approved' });
    const res = await approve();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(Attendance.updateMany).not.toHaveBeenCalled();
  });

  it('TC-WFH-AP08 @smoke someone who is neither the owner nor the assigned reviewer is refused, attendance untouched', async () => {
    pendingRequest(todayKey(), todayKey());
    const res = await approve({ accountType: 'member', userId: OID(321) });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(Attendance.updateMany).not.toHaveBeenCalled();
  });

  it('TC-WFH-AP09 @regression an unknown request is a 404', async () => {
    pendingRequest(todayKey(), todayKey());
    M(WFHRequest.findById).mockResolvedValue(null);
    const res = await approve();
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

// ───────────────────────────── each person works their OWN shift ─────────────────────────────
// 2 Mar 2099 is a Monday; 7 Mar a Saturday; 8 Mar a Sunday. These use the REAL day counting.
const SIX_DAY = { _id: 's6', workDays: [1, 2, 3, 4, 5, 6] };       // works Saturday, off Sunday
const SEVEN_DAY = { _id: 's7', workDays: [0, 1, 2, 3, 4, 5, 6] };  // never off
const MON = '2099-03-02', SAT = '2099-03-07', SUN = '2099-03-08';
const withShifts = (...rows: any[]) => M(Shift.find).mockReturnValue({ select: () => ({ lean: async () => rows }) });

describe('wfh assign — days are counted by each person\'s own shift', () => {
  const team = [
    { _id: OID(1), name: 'Ravi' },                       // no shift of their own → workspace default (Mon–Fri)
    { _id: OID(2), name: 'Zoe', shiftId: 's6' },         // Mon–Sat
    { _id: OID(3), name: 'Anam', shiftId: 's7' },        // every day
  ];
  const ready = (members = team) => {
    setupAssign({ members });
    M(countWorkingDays).mockImplementation(realCountWorkingDays as any);
    withShifts(SIX_DAY, SEVEN_DAY);
  };
  const totalsByName = (body: any) => Object.fromEntries(body.assigned.map((a: any) => [a.name, a.totalDays]));

  it('TC-WFH-S01 @smoke one Mon–Sun range gives each person their own number of days', async () => {
    ready();
    const res = await assign({ memberIds: [OID(1), OID(2), OID(3)], startDate: MON, endDate: SUN });
    expect(res.status).toHaveBeenCalledWith(201);
    const body = res.json.mock.calls[0][0];
    expect(totalsByName(body)).toEqual({ Ravi: 5, Zoe: 6, Anam: 7 });
    expect(created().map((d: any) => d.totalDays)).toEqual([5, 6, 7]);
    expect(body.totalDays).toBe(7); // the largest; each person's own is in `assigned`
    expect(body.skipped).toEqual([]);
  });

  it('TC-WFH-S02 @smoke a Saturday goes only to people who work Saturdays; the others are skipped with the reason', async () => {
    ready();
    const res = await assign({ memberIds: [OID(1), OID(2), OID(3)], startDate: SAT });
    expect(res.status).toHaveBeenCalledWith(201);
    const body = res.json.mock.calls[0][0];
    expect(totalsByName(body)).toEqual({ Zoe: 1, Anam: 1 });
    expect(body.skipped).toEqual([{ memberId: OID(1), name: 'Ravi', reason: 'No working day for their shift in those dates' }]);
    expect(created().map((d: any) => d.requestedBy)).toEqual([OID(2), OID(3)]);
  });

  it('TC-WFH-S03 @smoke a Sunday is a working day only for the 7-day shift', async () => {
    ready();
    const res = await assign({ memberIds: [OID(1), OID(2), OID(3)], startDate: SUN });
    const body = res.json.mock.calls[0][0];
    expect(body.assigned.map((a: any) => a.name)).toEqual(['Anam']);
    expect(body.skipped.map((s: any) => s.name).sort()).toEqual(['Ravi', 'Zoe']);
  });

  it('TC-WFH-S04 @smoke if NOBODY chosen works any day in the range, it is the range that is refused (400) and nothing is created', async () => {
    ready([team[0], { _id: OID(4), name: 'Bela' }]); // both on the default Mon–Fri
    const res = await assign({ memberIds: [OID(1), OID(4)], startDate: SAT });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Selected date range has no working days' });
    expect(WFHRequest.insertMany).not.toHaveBeenCalled();
  });

  it('TC-WFH-S05 @smoke a half-day on a Saturday goes to the person who works it, as 0.5', async () => {
    ready();
    const res = await assign({ memberIds: [OID(1), OID(2)], startDate: SAT, isHalfDay: true, halfDayPeriod: 'morning' });
    const body = res.json.mock.calls[0][0];
    expect(totalsByName(body)).toEqual({ Zoe: 0.5 });
    expect(body.skipped[0]).toMatchObject({ name: 'Ravi', reason: 'No working day for their shift in those dates' });
    expect(created()[0]).toMatchObject({ isHalfDay: true, halfDayPeriod: 'morning', totalDays: 0.5 });
  });

  it('TC-WFH-S06 @regression the notice each person gets states THEIR days, not someone else\'s', async () => {
    ready();
    await assign({ memberIds: [OID(1), OID(2)], startDate: MON, endDate: SUN });
    const calls = M(createActivityNotification).mock.calls.map((c) => c[0]);
    expect(calls.find((c) => c.baseRecipientIds[0] === OID(1)).message).toContain('5 day(s)');
    expect(calls.find((c) => c.baseRecipientIds[0] === OID(2)).message).toContain('6 day(s)');
  });

  it('TC-WFH-S07 @regression people skipped for their shift are listed alongside people skipped for a clash', async () => {
    const d = holidayDay(SAT);
    setupAssign({ members: team, existing: [{ requestedBy: OID(3), startDate: d, endDate: d, isHalfDay: false, halfDayPeriod: null }] });
    M(countWorkingDays).mockImplementation(realCountWorkingDays as any);
    withShifts(SIX_DAY, SEVEN_DAY);
    const res = await assign({ memberIds: [OID(1), OID(2), OID(3)], startDate: SAT });
    const body = res.json.mock.calls[0][0];
    expect(body.assigned.map((a: any) => a.name)).toEqual(['Zoe']);
    expect(Object.fromEntries(body.skipped.map((s: any) => [s.name, s.reason]))).toEqual({
      Ravi: 'No working day for their shift in those dates',
      Anam: 'Already has a WFH request on those dates',
    });
  });

  it('TC-WFH-S08 @regression the shifts looked up are exactly the ones these people are on', async () => {
    ready();
    await assign({ memberIds: [OID(1), OID(2), OID(3)], startDate: MON });
    expect(M(Shift.find).mock.calls[0][0]).toEqual({ _id: { $in: ['s6', 's7'] } });
  });

  it('TC-WFH-S09 @regression a holiday is skipped for everyone, whatever their shift', async () => {
    ready();
    // Tue 3 Mar is a holiday: Mon–Wed is 2 working days for Ravi, 2 for Zoe too
    M(getHolidayMap).mockResolvedValue(new Map([['2099-03-03', { name: 'Holi' }]]));
    const res = await assign({ memberIds: [OID(1), OID(2)], startDate: MON, endDate: '2099-03-04' });
    expect(totalsByName(res.json.mock.calls[0][0])).toEqual({ Ravi: 2, Zoe: 2 });
  });
});

describe('wfh submit — a member\'s own request is counted by THEIR shift too', () => {
  const sixDayMember = () => { setup({ workspaceMax: 10, shiftId: 's6' }); M(countWorkingDays).mockImplementation(realCountWorkingDays as any); withShifts(SIX_DAY); };
  const defaultMember = () => { setup({ workspaceMax: 10 }); M(countWorkingDays).mockImplementation(realCountWorkingDays as any); };

  it('TC-WFH-S10 @smoke a member who works Saturdays can ask for a Saturday — one working day', async () => {
    sixDayMember();
    const res = await submit({ startDate: SAT, endDate: SAT, reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(M(WFHRequest.create).mock.calls[0][0].totalDays).toBe(1);
  });

  it('TC-WFH-S11 @smoke the same Saturday, for a member on the default Mon–Fri, has no working day', async () => {
    defaultMember();
    const res = await submit({ startDate: SAT, endDate: SAT, reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Selected date range has no working days' });
  });

  it('TC-WFH-S12 @smoke Mon–Sat is six days on the 6-day shift and five on the default', async () => {
    sixDayMember();
    await submit({ startDate: MON, endDate: SAT, reason: 'x' });
    expect(M(WFHRequest.create).mock.calls[0][0].totalDays).toBe(6);
    defaultMember();
    await submit({ startDate: MON, endDate: SAT, reason: 'x' });
    const calls = M(WFHRequest.create).mock.calls;
    expect(calls[calls.length - 1][0].totalDays).toBe(5);
  });

  it('TC-WFH-S13 @regression the monthly allowance is measured in THEIR days', async () => {
    setup({ workspaceMax: 5, shiftId: 's6' });
    M(countWorkingDays).mockImplementation(realCountWorkingDays as any);
    withShifts(SIX_DAY);
    const res = await submit({ startDate: MON, endDate: SAT, reason: 'x' }); // 6 days > 5
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      message: 'This request needs 6 days of WFH in March 2099, but your limit is 5 days per month',
    });
  });

  it('TC-WFH-S14 @regression a member with no shift of their own still follows the workspace default (nothing changed for them)', async () => {
    defaultMember();
    const res = await submit({ startDate: MON, endDate: '2099-03-06', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(M(WFHRequest.create).mock.calls[0][0].totalDays).toBe(5);
    expect(M(Shift.find)).not.toHaveBeenCalled(); // no shift query at all
  });

  it('TC-WFH-S15 @regression a half-day on a Saturday works only on a shift that includes Saturdays', async () => {
    sixDayMember();
    const ok = await submit({ startDate: SAT, isHalfDay: true, halfDayPeriod: 'morning', reason: 'x' });
    expect(ok.status).toHaveBeenCalledWith(201);
    defaultMember();
    const no = await submit({ startDate: SAT, isHalfDay: true, halfDayPeriod: 'morning', reason: 'x' });
    expect(no.status).toHaveBeenCalledWith(400);
  });
});

describe('wfh calendar — says whose days off differ', () => {
  const cal = async () => { const res = mkRes(); await getWFHCalendar(mkAssignReq({}, { query: {} }), res); return res.json.mock.calls[0][0]; };

  it('TC-WFH-S16 @smoke lists ONLY the people whose shift differs from the workspace default', async () => {
    activeMembers([{ _id: OID(1) }, { _id: OID(2), shiftId: 's6' }, { _id: OID(3), shiftId: 's7' }]);
    withShifts(SIX_DAY, SEVEN_DAY);
    M(getHolidayMap).mockResolvedValue(new Map());
    const body = await cal();
    expect(body.weeklyOffDays).toEqual([0, 6]);
    expect(body.memberWeeklyOff).toEqual({ [OID(2)]: [0], [OID(3)]: [] });
  });

  it('TC-WFH-S17 @smoke when nobody differs the list is empty (payload stays tiny)', async () => {
    activeMembers([{ _id: OID(1) }, { _id: OID(2) }]);
    M(getHolidayMap).mockResolvedValue(new Map());
    expect((await cal()).memberWeeklyOff).toEqual({});
  });

  it('TC-WFH-S18 @regression someone on a shift that matches the default is not listed', async () => {
    activeMembers([{ _id: OID(1), shiftId: 'sd' }]);
    withShifts({ _id: 'sd', workDays: [1, 2, 3, 4, 5] }); // same as the default
    M(getHolidayMap).mockResolvedValue(new Map());
    expect((await cal()).memberWeeklyOff).toEqual({});
  });

  it('TC-WFH-S19 @regression only ACTIVE members of this workspace are considered', async () => {
    activeMembers([]);
    M(getHolidayMap).mockResolvedValue(new Map());
    await cal();
    expect(M(TeamMember.find).mock.calls[0][0]).toMatchObject({ invitedBy: OID(100), status: 'active', isDeleted: { $ne: true } });
  });

  it('TC-WFH-S20 @regression an unknown weekday order is irrelevant: [6,0] equals [0,6]', async () => {
    activeMembers([{ _id: OID(1), shiftId: 'sx' }]);
    withShifts({ _id: 'sx', workDays: [1, 2, 3, 4, 5] });
    M(getHolidayMap).mockResolvedValue(new Map());
    expect((await cal()).memberWeeklyOff).toEqual({});
  });
});


// ─── Monthly allowance ────────────────────────────────────────────────────────
// The limit is a total per calendar month. Pending + approved self-requests count (half-day = 0.5); admin-assigned
// days don't. One request may be as long as the month's remaining allowance.
const at = (d: string) => startOfISTDay(new Date(d));
const req = (from: string, to: string, extra: any = {}) => ({ startDate: at(from), endDate: at(to), isHalfDay: false, halfDayPeriod: null, status: 'approved', ...extra });
const half = (d: string, period: 'morning' | 'afternoon') => req(d, d, { isHalfDay: true, halfDayPeriod: period });

describe('wfh — monthly allowance on submit', () => {
  it('TC-WFH-M01 @smoke Mon, Wed, Fri as three single-day requests: the third is refused once the month\'s 2 days are used', async () => {
    setup({ workspaceMax: 2, working: 1, existing: [req('2099-03-02', '2099-03-02'), req('2099-03-04', '2099-03-04')] });
    const res = await submit({ startDate: '2099-03-06', endDate: '2099-03-06', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      message: 'You have 0 days of WFH left in March 2099 (2 of 2 already used or pending), but this request needs 1',
    });
    expect(M(WFHRequest.create)).not.toHaveBeenCalled();
  });

  it('TC-WFH-M02 @smoke the first two single days are fine', async () => {
    setup({ workspaceMax: 2, working: 1, existing: [req('2099-03-02', '2099-03-02')] });
    const res = await submit({ startDate: '2099-03-04', endDate: '2099-03-04', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('TC-WFH-M03 @smoke when the admin raises the allowance, a longer request goes through (3 days with a limit of 4)', async () => {
    setup({ workspaceMax: 4, working: 3 });
    const res = await submit({ startDate: '2099-03-09', endDate: '2099-03-11', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('TC-WFH-M04 @regression used days are added to the request, and the message says what is left', async () => {
    setup({ workspaceMax: 3, working: 2, existing: [req('2099-03-09', '2099-03-10')] }); // 2 of 3 used
    const res = await submit({ startDate: '2099-03-16', endDate: '2099-03-17', reason: 'x' }); // needs 2, 1 left
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      message: 'You have 1 day of WFH left in March 2099 (2 of 3 already used or pending), but this request needs 2',
    });
  });

  it('TC-WFH-M05 @regression a personal allowance replaces the default, and the message says it was set by the admin', async () => {
    setup({ workspaceMax: 2, memberOverride: 6, working: 2, existing: [req('2099-03-09', '2099-03-12')] }); // 4 of 6 used
    expect((await submit({ startDate: '2099-03-16', endDate: '2099-03-17', reason: 'x' })).status).toHaveBeenCalledWith(201);

    setup({ workspaceMax: 2, memberOverride: 5, working: 2, existing: [req('2099-03-09', '2099-03-12')] }); // 4 of 5 used
    const res = await submit({ startDate: '2099-03-16', endDate: '2099-03-17', reason: 'x' });
    expect(res.json).toHaveBeenCalledWith({
      message: 'You have 1 day of WFH left in March 2099 (4 of 5 already used or pending), but this request needs 2 (limit set by your admin)',
    });
  });

  it('TC-WFH-M06 @regression half-days count 0.5', async () => {
    setup({ workspaceMax: 2, working: 1, existing: [half('2099-03-02', 'morning'), half('2099-03-04', 'morning'), half('2099-03-09', 'morning')] }); // 1.5 used
    const res = await submit({ startDate: '2099-03-16', endDate: '2099-03-16', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      message: 'You have 0.5 days of WFH left in March 2099 (1.5 of 2 already used or pending), but this request needs 1',
    });
    // …but another half-day still fits
    setup({ workspaceMax: 2, working: 1, existing: [half('2099-03-02', 'morning'), half('2099-03-04', 'morning'), half('2099-03-09', 'morning')] });
    expect((await submit({ startDate: '2099-03-16', isHalfDay: true, halfDayPeriod: 'afternoon', reason: 'x' })).status).toHaveBeenCalledWith(201);
  });

  it('TC-WFH-M07 @regression only the person\'s own pending/approved requests count — never admin-assigned ones', async () => {
    setup({ workspaceMax: 2, working: 1 });
    await submit({ startDate: '2099-03-04', endDate: '2099-03-04', reason: 'x' });
    const filters = M(WFHRequest.find).mock.calls.map((c) => c[0]);
    const usage = filters.find((f: any) => f.isAssigned);
    expect(usage).toMatchObject({ requestedBy: 'm1', status: { $in: ['pending', 'approved'] }, isAssigned: { $ne: true } });
  });

  it('TC-WFH-M08 @regression a request that crosses a month is checked month by month, not as one lump', async () => {
    // Mon 30 – Thu 2: Mon+Tue in March, Wed+Thu in April → 2 + 2, each month within an allowance of 2
    setup({ workspaceMax: 2, working: 4 });
    expect((await submit({ startDate: '2099-03-30', endDate: '2099-04-02', reason: 'x' })).status).toHaveBeenCalledWith(201);

    // March already has one day used → March now needs 2 but only 1 is left
    setup({ workspaceMax: 2, working: 4, existing: [req('2099-03-09', '2099-03-09')] });
    const res = await submit({ startDate: '2099-03-30', endDate: '2099-04-02', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      message: 'You have 1 day of WFH left in March 2099 (1 of 2 already used or pending), but this request needs 2',
    });
  });

  it('TC-WFH-M09 @regression an overlapping request is still a 409 (checked before the allowance)', async () => {
    setup({ workspaceMax: 1, working: 1, existing: [req('2099-03-02', '2099-03-02')] });
    const res = await submit({ startDate: '2099-03-02', endDate: '2099-03-02', reason: 'x' });
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('TC-WFH-M10 @smoke the settings call tells a member how much of this month they have used', async () => {
    setup({ workspaceMax: 3 });
    M(TeamMember.findById).mockReturnValue({ select: jest.fn().mockResolvedValue({ wfhMaxDaysPerRequest: null, shiftId: null }) });
    const thisMonth = istDateKey(new Date()).slice(0, 7);
    const day = at(`${thisMonth}-15`);
    M(WFHRequest.find).mockResolvedValue([{ startDate: day, endDate: day, isHalfDay: false, status: 'approved' }]);
    const res = mkRes();
    await getWFHSettings(mkReq(), res);
    const body = res.json.mock.calls[0][0];
    expect(body.effectiveMaxDaysPerMonth).toBe(3);
    // the 15th may fall on a weekend, which is not a working day; either way used + remaining add up to the limit
    expect(body.monthlyUsage).toMatchObject({ month: thisMonth, limit: 3 });
    expect(body.monthlyUsage.used + body.monthlyUsage.remaining).toBe(3);
  });

  it('TC-WFH-M11 @regression admin "Assign WFH" is not subject to the monthly allowance', async () => {
    // the assign handler never reads the allowance: it must not call the usage query's isAssigned filter
    const src = require('fs').readFileSync(require('path').join(__dirname, '../../../src/controllers/wfh.ts'), 'utf8');
    const assignBody = src.slice(src.indexOf('export async function assignWFH'), src.indexOf('export async function getWFHCalendar'));
    expect(assignBody).not.toMatch(/wfhUsedByMonth|checkWfhMonthlyAllowance|effectiveWfhLimit/);
  });
});
