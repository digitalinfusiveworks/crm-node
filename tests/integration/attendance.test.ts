/**
 * Shifts, Attendance (check-in/out, lateness, day status, history, team views),
 * Attendance Corrections and Work From Home.
 *
 * The clock is frozen around Wed 10 Jun 2026 (IST) so lateness / day
 * boundaries are deterministic.
 */
import Attendance from '../../src/models/Attendance';
import TeamMember from '../../src/models/TeamMember';
import Shift from '../../src/models/Shift';
import User from '../../src/models/User';
import { api, as } from '../helpers/api';
import { createOwner, createMember, missingId, READ_ONLY } from '../helpers/factories';
import { freezeTime, setTime, unfreezeTime, ist } from '../helpers/clock';

const WED = '2026-06-10';
afterEach(() => unfreezeTime());

describe('Shifts (/api/shifts)', () => {
  it('TC-SHIFT-001 @smoke owner creates, lists, updates and deletes a shift', async () => {
    const owner = await createOwner();
    const created = await as(owner.token).post('/api/shifts').send({ name: 'Night', startTime: '22:00', endTime: '06:00', workDays: [1, 2, 3], gracePeriodMinutes: 10 });
    expect(created.status).toBe(201);
    expect(created.body.shift).toMatchObject({ name: 'Night', gracePeriodMinutes: 10, isDefault: false, workDays: [1, 2, 3] });
    const id = created.body.shift._id;
    expect((await as(owner.token).get('/api/shifts')).body.shifts).toHaveLength(1);
    const upd = await as(owner.token).put(`/api/shifts/${id}`).send({ name: 'Late Night', isDefault: true });
    expect(upd.body.shift).toMatchObject({ name: 'Late Night', isDefault: true });
    expect((await as(owner.token).delete(`/api/shifts/${id}`)).status).toBe(200);
    expect((await as(owner.token).get('/api/shifts')).body.shifts).toHaveLength(0);
  });

  it('TC-SHIFT-002 only one default shift per workspace', async () => {
    const owner = await createOwner();
    await as(owner.token).post('/api/shifts').send({ name: 'A', startTime: '09:00', endTime: '18:00', isDefault: true }).expect(201);
    await as(owner.token).post('/api/shifts').send({ name: 'B', startTime: '10:00', endTime: '19:00', isDefault: true }).expect(201);
    const defaults = await Shift.find({ createdBy: owner.id, isDefault: true });
    expect(defaults.map((s) => s.name)).toEqual(['B']);
  });

  it('TC-SHIFT-003 invalid HH:mm is rejected (currently a 500 carrying the raw validation message)', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/shifts').send({ name: 'Bad', startTime: '9am', endTime: '18:00' });
    expect(res.status).toBe(500);
    expect(res.body.message).toMatch(/startTime/);
  });

  it('TC-SHIFT-004 assigning a shift to a member, then reverting to default', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const shift = (await as(owner.token).post('/api/shifts').send({ name: 'Early', startTime: '07:00', endTime: '16:00' })).body.shift;
    const res = await as(owner.token).patch(`/api/shifts/assign/${m.id}`).send({ shiftId: shift._id });
    expect(res.body.message).toBe('Shift assigned');
    expect(String((await TeamMember.findById(m.id))!.shiftId)).toBe(shift._id);
    const revert = await as(owner.token).patch(`/api/shifts/assign/${m.id}`).send({ shiftId: null });
    expect(revert.body.message).toBe('Shift assignment removed (will use default)');
    expect((await as(owner.token).patch(`/api/shifts/assign/${m.id}`).send({ shiftId: missingId() })).status).toBe(404);
    expect((await as(owner.token).patch(`/api/shifts/assign/${missingId()}`).send({ shiftId: null })).status).toBe(404);
  });

  it('TC-SHIFT-005 deleting a shift un-assigns it from members', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const shift = (await as(owner.token).post('/api/shifts').send({ name: 'X', startTime: '07:00', endTime: '16:00' })).body.shift;
    await as(owner.token).patch(`/api/shifts/assign/${m.id}`).send({ shiftId: shift._id }).expect(200);
    await as(owner.token).delete(`/api/shifts/${shift._id}`).expect(200);
    expect((await TeamMember.findById(m.id))!.shiftId).toBeNull();
  });

  it('TC-SHIFT-006 shifts are owner/Admin only and workspace-scoped', async () => {
    const owner = await createOwner();
    const mgr = await createMember(owner, { accessLevel: 'Manager', permissions: { team: READ_ONLY } });
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expect((await as(mgr.token).get('/api/shifts')).status).toBe(403);
    expect((await as(admin.token).get('/api/shifts')).status).toBe(200);
    const shift = (await as(owner.token).post('/api/shifts').send({ name: 'X', startTime: '07:00', endTime: '16:00' })).body.shift;
    const stranger = await createOwner();
    expect((await as(stranger.token).put(`/api/shifts/${shift._id}`).send({ name: 'pwn' })).status).toBe(404);
  });
});

describe('Attendance — check-in / check-out', () => {
  it('TC-ATT-001 @smoke on-time check-in, checkout after 9h → present with hours label', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '08:55'));
    const inRes = await as(m.token).patch('/api/attendance/checkin');
    expect(inRes.status).toBe(201);
    expect(inRes.body.attendance).toMatchObject({ isLate: false, status: 'present', shiftSnapshot: { name: 'General Shift', startTime: '09:00', endTime: '18:00' } });
    setTime(ist(WED, '17:55'));
    const outRes = await as(m.token).patch('/api/attendance/checkout');
    expect(outRes.status).toBe(200);
    expect(outRes.body.attendance).toMatchObject({ hoursWorked: 9, hoursWorkedLabel: '9h', dayStatus: 'present' });
    expect((await as(m.token).get('/api/attendance/today')).body.attendance.checkOut).toBeTruthy();
  });

  it('TC-ATT-002 late only after shift start + grace period', async () => {
    const owner = await createOwner();
    const onTime = await createMember(owner);
    const late = await createMember(owner);
    const shift = (await as(owner.token).post('/api/shifts').send({ name: 'G', startTime: '09:00', endTime: '18:00', gracePeriodMinutes: 15 })).body.shift;
    await as(owner.token).patch(`/api/shifts/assign/${onTime.id}`).send({ shiftId: shift._id });
    await as(owner.token).patch(`/api/shifts/assign/${late.id}`).send({ shiftId: shift._id });
    freezeTime(ist(WED, '09:15'));
    expect((await as(onTime.token).patch('/api/attendance/checkin')).body.attendance.isLate).toBe(false);
    setTime(ist(WED, '09:16'));
    expect((await as(late.token).patch('/api/attendance/checkin')).body.attendance.isLate).toBe(true);
  });

  it.each([
    [3, 'absent'],
    [5, 'half_day'],
    [8, 'present'],
  ])('TC-ATT-003 %sh worked → dayStatus %s (default 8h/4h thresholds)', async (hours, status) => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '09:00'));
    await as(m.token).patch('/api/attendance/checkin').expect(201);
    setTime(ist(WED, `${String(9 + hours).padStart(2, '0')}:00`));
    expect((await as(m.token).patch('/api/attendance/checkout')).body.attendance.dayStatus).toBe(status);
  });

  it("TC-ATT-004 uses the workspace's custom thresholds", async () => {
    const owner = await createOwner();
    await User.updateOne({ _id: owner.id }, { attendanceSettings: { dailyRequiredHours: 8, minimumPresentHours: 6, minimumHalfDayHours: 3 } });
    const m = await createMember(owner);
    freezeTime(ist(WED, '09:00'));
    await as(m.token).patch('/api/attendance/checkin');
    setTime(ist(WED, '15:00'));
    expect((await as(m.token).patch('/api/attendance/checkout')).body.attendance.dayStatus).toBe('present');
  });

  it('TC-ATT-004b @smoke checkout reports the time still owed and the Earned Leave it will cost (null when the day is complete)', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '09:00'));
    await as(m.token).patch('/api/attendance/checkin').expect(201);
    setTime(ist(WED, '15:30')); // 6.5h of the default 8h day
    const short = await as(m.token).patch('/api/attendance/checkout').expect(200);
    expect(short.body.shortfall).toEqual({ requiredHours: 8, workedHours: 6.5, missingHours: 1.5, missingLabel: '1h 30m', deductionDays: 0.25 });

    const full = await createMember(owner);
    setTime(ist(WED, '09:00'));
    await as(full.token).patch('/api/attendance/checkin').expect(201);
    setTime(ist(WED, '17:00'));
    expect((await as(full.token).patch('/api/attendance/checkout')).body.shortfall).toBeNull();
  });

  it('TC-ATT-005 double check-in → 409; checkout without check-in → 404; double checkout → 409', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '09:00'));
    expect((await as(m.token).patch('/api/attendance/checkout')).status).toBe(404);
    await as(m.token).patch('/api/attendance/checkin').expect(201);
    expect((await as(m.token).patch('/api/attendance/checkin')).status).toBe(409);
    await as(m.token).patch('/api/attendance/checkout').expect(200);
    expect((await as(m.token).patch('/api/attendance/checkout')).status).toBe(409);
  });

  it('TC-ATT-006 IST day boundary: 23:50 and 00:10 IST are different days', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '23:50'));
    await as(m.token).patch('/api/attendance/checkin').expect(201);
    setTime(ist('2026-06-11', '00:10'));
    expect((await as(m.token).patch('/api/attendance/checkin')).status).toBe(201);
    expect(await Attendance.countDocuments({ teamMemberId: m.id })).toBe(2);
  });

  it('TC-ATT-007 an approved WFH day stamps the attendance status "wfh"', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist('2026-06-09', '10:00'));
    const wfh = await as(m.token).post('/api/attendance/wfh/request').send({ startDate: WED, endDate: WED, reason: 'Plumber visit' });
    await as(owner.token).patch(`/api/attendance/wfh/${wfh.body.wfhRequest._id}/approve`).send({}).expect(200);
    setTime(ist(WED, '09:00'));
    expect((await as(m.token).patch('/api/attendance/checkin')).body.attendance.status).toBe('wfh');
  });

  it('TC-ATT-008 requires authentication', async () => {
    expect((await api().patch('/api/attendance/checkin')).status).toBe(401);
  });
});

async function seedDay(memberId: string, workspaceId: string, date: string, inT: string, outT: string | null, extra: any = {}) {
  return Attendance.create({
    teamMemberId: memberId, workspaceId, date: ist(date), checkIn: ist(date, inT),
    checkOut: outT ? ist(date, outT) : undefined,
    hoursWorked: outT ? (Date.parse(ist(date, outT)) - Date.parse(ist(date, inT))) / 3600_000 : undefined,
    isLate: inT > '09:00', shiftSnapshot: { name: 'G', startTime: '09:00', endTime: '18:00' }, ...extra,
  });
}

describe('Attendance — history & team views', () => {
  it('TC-ATT-010 my monthly history summarises days, lateness and hours', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    await seedDay(m.id, owner.id, '2026-06-01', '09:00', '18:00', { dayStatus: 'present' });
    await seedDay(m.id, owner.id, '2026-06-02', '09:30', '13:30', { dayStatus: 'half_day' });
    await seedDay(m.id, owner.id, '2026-05-29', '09:00', '18:00'); // other month
    const res = await as(m.token).get('/api/attendance/my?month=2026-06');
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ totalDays: 2, present: 1, late: 1, totalHours: 13, totalHoursLabel: '13h', dayStatusCounts: { present: 1, halfDay: 1 } });
  });

  it('TC-ATT-011 my-range builds a per-day breakdown (weekly-off, absent, upcoming)', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '12:00'));
    await seedDay(m.id, owner.id, '2026-06-08', '09:00', '18:00', { dayStatus: 'present' }); // Mon
    const res = await as(m.token).get('/api/attendance/my-range?from=2026-06-06&to=2026-06-12');
    expect(res.status).toBe(200);
    const byDate = Object.fromEntries(res.body.days.map((d: any) => [d.date, d.status]));
    expect(byDate).toEqual({
      '2026-06-06': 'weekly_off', '2026-06-07': 'weekly_off', '2026-06-08': 'present',
      '2026-06-09': 'absent', '2026-06-10': 'upcoming', '2026-06-11': 'upcoming', '2026-06-12': 'upcoming',
    });
  });

  it.each([
    ['', '"from" and "to" query params are required (YYYY-MM-DD)'],
    ['?from=garbage&to=2026-06-01', 'Invalid date format, expected YYYY-MM-DD'],
    ['?from=2026-06-10&to=2026-06-01', '"to" date must be on or after "from" date'],
  ])('TC-ATT-012 my-range validates query %p', async (qs, message) => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const res = await as(m.token).get(`/api/attendance/my-range${qs}`);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-ATT-013 team view: present / late / absent for a given day', async () => {
    const owner = await createOwner();
    const onTime = await createMember(owner, { name: 'On Time' });
    const late = await createMember(owner, { name: 'Late' });
    await createMember(owner, { name: 'Absent' });
    await seedDay(onTime.id, owner.id, WED, '09:00', '18:00');
    await seedDay(late.id, owner.id, WED, '10:00', null);
    const res = await as(owner.token).get(`/api/attendance/team?date=${WED}`);
    expect(res.status).toBe(200);
    expect(res.body.date).toBe(WED);
    expect(res.body.summary).toMatchObject({ total: 4, present: 2, late: 1, checkedOut: 1, stillIn: 1, absent: 1 });
  });

  it('TC-ATT-014 team views need owner or team:read', async () => {
    const owner = await createOwner();
    const plain = await createMember(owner, { permissions: { leads: READ_ONLY } });
    const teamReader = await createMember(owner, { permissions: { team: READ_ONLY } });
    expect((await as(plain.token).get('/api/attendance/team')).status).toBe(403);
    expect((await as(teamReader.token).get('/api/attendance/team')).status).toBe(200);
    expect((await as(teamReader.token).get('/api/attendance/summary')).status).toBe(200);
    expect((await as(teamReader.token).get(`/api/attendance/member/${plain.id}`)).status).toBe(200);
  });

  it('TC-ATT-015 team-range returns a per-member summary', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '20:00'));
    await seedDay(m.id, owner.id, WED, '09:00', '18:00', { dayStatus: 'present' });
    const res = await as(owner.token).get(`/api/attendance/team-range?from=${WED}&to=${WED}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ from: WED, to: WED, rangeDays: 1 });
    expect(JSON.stringify(res.body.summary)).toContain(m.id);
  });
});

describe('Attendance — corrections', () => {
  async function setupWithRecord() {
    const owner = await createOwner();
    const m = await createMember(owner);
    const rec = await seedDay(m.id, owner.id, WED, '09:00', '11:00', { dayStatus: 'absent' });
    return { owner, m, rec };
  }

  it('TC-ATTCOR-001 @smoke member requests a correction; owner approves; hours are recalculated', async () => {
    const { owner, m, rec } = await setupWithRecord();
    const sub = await as(m.token).post(`/api/attendance/${rec._id}/correction`).send({ proposedCheckOut: ist(WED, '18:00'), reason: 'Forgot to check out' });
    expect(sub.status).toBe(201);
    expect(sub.body.correction).toMatchObject({ status: 'pending', reviewerModel: 'User', reviewerId: owner.id });
    expect((await as(owner.token).get('/api/attendance/corrections/pending')).body.total).toBe(1);
    const ok = await as(owner.token).patch(`/api/attendance/corrections/${sub.body.correction._id}/approve`).send({ reviewNote: 'ok' });
    expect(ok.status).toBe(200);
    expect(ok.body.attendance).toMatchObject({ hoursWorked: 9, correctionStatus: 'approved', hoursWorkedLabel: '9h' });
    expect((await as(m.token).get('/api/attendance/corrections/mine')).body.corrections[0].status).toBe('approved');
  });

  it('TC-ATTCOR-002 approving a correction should also recompute dayStatus (2h absent → 9h present)', async () => {
    const { owner, m, rec } = await setupWithRecord();
    const sub = await as(m.token).post(`/api/attendance/${rec._id}/correction`).send({ proposedCheckOut: ist(WED, '18:00'), reason: 'x' });
    const ok = await as(owner.token).patch(`/api/attendance/corrections/${sub.body.correction._id}/approve`).send({});
    expect(ok.body.attendance.dayStatus).toBe('present');
  });

  it('TC-ATTCOR-003 the reporting manager reviews; unrelated members cannot; no double review', async () => {
    const owner = await createOwner();
    const mgr = await createMember(owner, { name: 'Mgr' });
    const m = await createMember(owner, { reportingManager: mgr.id });
    const outsider = await createMember(owner);
    const rec = await seedDay(m.id, owner.id, WED, '09:00', null);
    const sub = await as(m.token).post(`/api/attendance/${rec._id}/correction`).send({ proposedCheckOut: ist(WED, '18:00'), reason: 'x' });
    expect(sub.body.correction.reviewerId).toBe(mgr.id);
    expect((await as(mgr.token).get('/api/attendance/corrections/pending')).body.total).toBe(1);
    expect((await as(outsider.token).patch(`/api/attendance/corrections/${sub.body.correction._id}/reject`).send({})).status).toBe(403);
    const rej = await as(mgr.token).patch(`/api/attendance/corrections/${sub.body.correction._id}/reject`).send({ reviewNote: 'no proof' });
    expect(rej.body.correction).toMatchObject({ status: 'rejected', reviewNote: 'no proof' });
    expect((await as(mgr.token).patch(`/api/attendance/corrections/${sub.body.correction._id}/approve`).send({})).status).toBe(409);
  });

  it.each([
    [{ reason: 'x' }],
    [{ proposedCheckIn: ist(WED, '10:00') }],
    [{ proposedCheckIn: 'not-a-date', reason: 'x' }],
    [{ proposedCheckOut: ist(WED, '08:00'), reason: 'x' }], // before check-in
  ])('TC-ATTCOR-004 validation %j → 400', async (body) => {
    const { m, rec } = await setupWithRecord();
    expect((await as(m.token).post(`/api/attendance/${rec._id}/correction`).send(body)).status).toBe(400);
  });

  it("TC-ATTCOR-005 one pending request at a time; can't submit for someone else's record", async () => {
    const { owner, m, rec } = await setupWithRecord();
    const other = await createMember(owner);
    await as(m.token).post(`/api/attendance/${rec._id}/correction`).send({ proposedCheckOut: ist(WED, '18:00'), reason: 'x' }).expect(201);
    expect((await as(m.token).post(`/api/attendance/${rec._id}/correction`).send({ proposedCheckOut: ist(WED, '17:00'), reason: 'y' })).status).toBe(409);
    expect((await as(other.token).post(`/api/attendance/${rec._id}/correction`).send({ proposedCheckOut: ist(WED, '17:00'), reason: 'y' })).status).toBe(404);
    expect((await as(owner.token).post(`/api/attendance/${rec._id}/correction`).send({ reason: 'y' })).status).toBe(403);
  });
});

describe('Work From Home (/api/attendance/wfh)', () => {
  beforeEach(() => freezeTime(ist('2026-06-08', '10:00'))); // Monday
  const wfh = (token: string, startDate: string, endDate: string, reason = 'x') =>
    as(token).post('/api/attendance/wfh/request').send({ startDate, endDate, reason });

  it('TC-WFH-001 @smoke member requests WFH → owner approves → appears in my list', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const sub = await wfh(m.token, '2026-06-10', '2026-06-12', 'Renovation');
    expect(sub.status).toBe(201);
    expect(sub.body.wfhRequest).toMatchObject({ totalDays: 3, status: 'pending', reviewerModel: 'User' });
    expect((await as(owner.token).get('/api/attendance/wfh/pending')).body.total).toBe(1);
    const ok = await as(owner.token).patch(`/api/attendance/wfh/${sub.body.wfhRequest._id}/approve`).send({ reviewNote: 'Fine' });
    expect(ok.body.wfhRequest).toMatchObject({ status: 'approved', reviewNote: 'Fine' });
    expect((await as(m.token).get('/api/attendance/wfh/my?status=approved')).body.total).toBe(1);
  });

  it('TC-WFH-002 counts only working days (weekend excluded)', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    expect((await wfh(m.token, '2026-06-12', '2026-06-15')).body.wfhRequest.totalDays).toBe(2); // Fri + Mon
  });

  it.each([
    [{ startDate: '2026-06-10', endDate: '2026-06-10' }, 'startDate, endDate and reason are required'],
    [{ startDate: '2026-06-01', endDate: '2026-06-02', reason: 'x' }, 'WFH cannot be requested for past dates'],
    [{ startDate: '2026-06-12', endDate: '2026-06-10', reason: 'x' }, 'endDate must be on or after startDate'],
    [{ startDate: '2026-06-13', endDate: '2026-06-14', reason: 'x' }, 'Selected date range has no working days'],
    [{ startDate: '2026-06-09', endDate: '2026-06-19', reason: 'x' }, 'This request needs 9 days of WFH in June 2026, but your limit is 5 days per month'],
  ])('TC-WFH-003 validation %j', async (body, message) => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const res = await as(m.token).post('/api/attendance/wfh/request').send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  // KNOWN BUG — startOfISTDay() throws RangeError on an unparsable date
  // before the controller's isNaN() guard runs, so the client gets a 500.
  it.failing('TC-WFH-003b [BUG] an unparsable date should be a 400, not a 500', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    expect((await wfh(m.token, 'nope', '2026-06-10')).status).toBe(400);
  });

  it('TC-WFH-009 @regression approving with no request body should succeed', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const r = (await wfh(m.token, '2026-06-10', '2026-06-10')).body.wfhRequest;
    expect((await as(owner.token).patch(`/api/attendance/wfh/${r._id}/approve`)).status).toBe(200);
  });

  it('TC-WFH-004 overlapping pending/approved requests are rejected (409)', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    await wfh(m.token, '2026-06-10', '2026-06-11').expect(201);
    expect((await wfh(m.token, '2026-06-11', '2026-06-12')).status).toBe(409);
  });

  it('TC-WFH-005 disabled setting blocks requests; settings are owner/Admin editable', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    expect((await as(m.token).get('/api/attendance/wfh/settings')).body.wfhSettings).toEqual({ enabled: true, maxDaysPerRequest: 5 });
    expect((await as(m.token).put('/api/attendance/wfh/settings').send({ enabled: false })).status).toBe(403);
    expect((await as(owner.token).put('/api/attendance/wfh/settings').send({ maxDaysPerRequest: 0 })).status).toBe(400);
    const upd = await as(owner.token).put('/api/attendance/wfh/settings').send({ enabled: false, maxDaysPerRequest: 10 });
    expect(upd.body.wfhSettings).toEqual({ enabled: false, maxDaysPerRequest: 10 });
    expect((await wfh(m.token, '2026-06-10', '2026-06-10')).body.message).toBe('Work From Home requests are not enabled for this workspace');
  });

  it('TC-WFH-006 cancel only own pending requests; reviewed requests cannot be re-reviewed', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const other = await createMember(owner);
    const r1 = (await wfh(m.token, '2026-06-10', '2026-06-10')).body.wfhRequest;
    expect((await as(other.token).delete(`/api/attendance/wfh/request/${r1._id}`)).status).toBe(404);
    expect((await as(m.token).delete(`/api/attendance/wfh/request/${r1._id}`)).body.wfhRequest.status).toBe('cancelled');
    expect((await as(m.token).delete(`/api/attendance/wfh/request/${r1._id}`)).status).toBe(400);
    const r2 = (await wfh(m.token, '2026-06-11', '2026-06-11')).body.wfhRequest;
    expect((await as(other.token).patch(`/api/attendance/wfh/${r2._id}/approve`).send({})).status).toBe(403);
    await as(owner.token).patch(`/api/attendance/wfh/${r2._id}/reject`).send({ reviewNote: 'Busy week' }).expect(200);
    expect((await as(owner.token).patch(`/api/attendance/wfh/${r2._id}/approve`).send({})).status).toBe(409);
  });

  it('TC-WFH-007 the owner applies for WFH and it is approved at once, then can be cancelled', async () => {
    const owner = await createOwner();
    const res = await wfh(owner.token, '2026-06-10', '2026-06-10');
    expect(res.status).toBe(201);
    expect(res.body.wfhRequest.status).toBe('approved');
    const list = (await as(owner.token).get('/api/attendance/wfh/requests')).body.requests;
    expect(list[0].requestedBy.name).toBeTruthy();
    const cancelled = await as(owner.token).patch(`/api/attendance/wfh/${res.body.wfhRequest._id}/cancel-request`).send({ reason: 'Plans changed' });
    expect(cancelled.body.wfhRequest.status).toBe('cancelled');
  });

  it('TC-WFH-008 workspace history is paginated, filterable and isolated', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    await wfh(m.token, '2026-06-10', '2026-06-10');
    await wfh(m.token, '2026-07-01', '2026-07-01');
    expect((await as(owner.token).get('/api/attendance/wfh/requests?limit=1')).body).toMatchObject({ total: 2, page: 1, limit: 1 });
    expect((await as(owner.token).get('/api/attendance/wfh/requests?month=2026-07')).body.total).toBe(1);
    expect((await as((await createOwner()).token).get('/api/attendance/wfh/requests')).body.total).toBe(0);
  });

  const half = (token: string, day: string, period: string, extra: object = {}) =>
    as(token).post('/api/attendance/wfh/request').send({ startDate: day, isHalfDay: true, halfDayPeriod: period, reason: 'x', ...extra });

  it('TC-WFH-010 @smoke an AFTERNOON half-day for today needs no hours worked first, counts 0.5 and stamps the day "wfh"', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '09:00'));
    // Not even checked in yet — the leave rule "work N hours before an afternoon half-day" does not apply to WFH.
    const sub = await half(m.token, WED, 'afternoon');
    expect(sub.status).toBe(201);
    expect(sub.body.wfhRequest).toMatchObject({ isHalfDay: true, halfDayPeriod: 'afternoon', totalDays: 0.5, status: 'pending' });
    await as(owner.token).patch(`/api/attendance/wfh/${sub.body.wfhRequest._id}/approve`).send({}).expect(200);
    expect((await as(m.token).patch('/api/attendance/checkin')).body.attendance.status).toBe('wfh');
  });

  it('TC-WFH-015 @smoke a single half-day WFH owes only half a day: 4h is complete, 2h reports the HALF-day shortfall', async () => {
    const owner = await createOwner();
    const a = await createMember(owner);
    const b = await createMember(owner);
    freezeTime(ist('2026-06-09', '10:00'));
    for (const [m, period] of [[a, 'morning'], [b, 'afternoon']] as const) {
      const sub = await as(m.token).post('/api/attendance/wfh/request').send({ startDate: WED, isHalfDay: true, halfDayPeriod: period, reason: 'x' });
      await as(owner.token).patch(`/api/attendance/wfh/${sub.body.wfhRequest._id}/approve`).send({}).expect(200);
    }
    setTime(ist(WED, '09:00'));
    await as(a.token).patch('/api/attendance/checkin').expect(201);
    await as(b.token).patch('/api/attendance/checkin').expect(201);
    setTime(ist(WED, '13:00')); // a: 4h → the half is complete
    expect((await as(a.token).patch('/api/attendance/checkout')).body.shortfall).toBeNull();
    setTime(ist(WED, '11:00')); // b: 2h of the 4h owed
    expect((await as(b.token).patch('/api/attendance/checkout')).body.shortfall)
      .toEqual({ requiredHours: 4, workedHours: 2, missingHours: 2, missingLabel: '2h', deductionDays: 0.25 });
  });

  // ── owner/admin assigns WFH directly (auto-approved) ──
  const assignWfh = (token: string, body: object) => as(token).post('/api/attendance/wfh/assign').send(body);

  it('TC-WFH-016 @smoke owner assigns WFH to two people for 2 days → already approved, in their lists, and check-in shows WFH', async () => {
    const owner = await createOwner();
    const a = await createMember(owner, { name: 'Ravi' });
    const b = await createMember(owner, { name: 'Zoe' });
    const res = await assignWfh(owner.token, { memberIds: [a.id, b.id], startDate: WED, endDate: '2026-06-11' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ message: 'WFH assigned to 2 people', totalDays: 2, skipped: [] });

    // nothing is waiting for approval
    expect((await as(owner.token).get('/api/attendance/wfh/pending')).body.total).toBe(0);
    const mine = await as(a.token).get('/api/attendance/wfh/my?status=approved');
    expect(mine.body.total).toBe(1);
    expect(mine.body.requests[0]).toMatchObject({ status: 'approved', isAssigned: true, totalDays: 2, reason: 'Assigned by Olivia Owner', reviewerModel: 'User' });

    // …and when they mark attendance on one of those days it shows WFH
    freezeTime(ist(WED, '09:00'));
    expect((await as(a.token).patch('/api/attendance/checkin')).body.attendance.status).toBe('wfh');
    expect((await as(b.token).patch('/api/attendance/checkin')).body.attendance.status).toBe('wfh');
  });

  it('TC-WFH-017 @smoke weekends are skipped: Fri → Mon is 2 working days', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const res = await assignWfh(owner.token, { memberIds: [m.id], startDate: '2026-06-12', endDate: '2026-06-15' });
    expect(res.status).toBe(201);
    expect(res.body.totalDays).toBe(2);
    expect((await assignWfh(owner.token, { memberIds: [m.id], startDate: '2026-06-13', endDate: '2026-06-14' })).body.message)
      .toBe('Selected date range has no working days');
  });

  it('TC-WFH-018 @smoke a public holiday is skipped, and the calendar endpoint reports it with the weekly-off days', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    await as(owner.token).post('/api/holidays').send({ date: '2026-06-17', name: 'Local festival' }).expect(201);

    const cal = await as(owner.token).get('/api/attendance/wfh/calendar?from=2026-06-01&to=2026-06-30');
    expect(cal.status).toBe(200);
    expect(cal.body).toMatchObject({ today: '2026-06-08', weeklyOffDays: [0, 6] });
    expect(cal.body.holidays).toEqual([{ date: '2026-06-17', name: 'Local festival' }]);
    // asked for nothing in particular → this month through twelve months ahead (clock is frozen on 8 Jun 2026)
    const dflt = await as(owner.token).get('/api/attendance/wfh/calendar');
    expect(dflt.body).toMatchObject({ today: '2026-06-08', from: '2026-06-01', to: '2027-06-30' });
    expect(dflt.body.holidays).toEqual([{ date: '2026-06-17', name: 'Local festival' }]);

    const res = await assignWfh(owner.token, { memberIds: [m.id], startDate: '2026-06-16', endDate: '2026-06-18' }); // Tue–Thu, Wed is the holiday
    expect(res.body.totalDays).toBe(2);
  });

  it('TC-WFH-019 @smoke a person who already has WFH is skipped, the others are still assigned; if nobody can be, 409', async () => {
    const owner = await createOwner();
    const a = await createMember(owner, { name: 'Ravi' });
    const b = await createMember(owner, { name: 'Zoe' });
    await wfh(b.token, WED, WED); // Zoe already has a pending request for that day

    const res = await assignWfh(owner.token, { memberIds: [a.id, b.id], startDate: WED });
    expect(res.status).toBe(201);
    expect(res.body.assigned.map((x: any) => x.name)).toEqual(['Ravi']);
    expect(res.body.skipped).toEqual([{ memberId: b.id, name: 'Zoe', reason: 'Already has a WFH request on those dates' }]);

    const again = await assignWfh(owner.token, { memberIds: [a.id, b.id], startDate: WED });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ message: 'Nobody could be assigned', assigned: [] });
  });

  it('TC-WFH-020 @smoke an admin may assign even past the day limit and with member requests switched off', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    await as(owner.token).put('/api/attendance/wfh/settings').send({ enabled: false, maxDaysPerRequest: 1 }).expect(200);
    expect((await wfh(m.token, '2026-06-15', '2026-06-15')).status).toBe(400); // the member themself can't
    const res = await assignWfh(owner.token, { memberIds: [m.id], startDate: '2026-06-15', endDate: '2026-06-19' });
    expect(res.status).toBe(201);
    expect(res.body.totalDays).toBe(5);
  });

  it('TC-WFH-021 @smoke an Admin-access member can assign too, and is recorded as the reviewer', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin', name: 'Ada Admin' });
    const m = await createMember(owner);
    const res = await assignWfh(admin.token, { memberIds: [m.id], startDate: WED });
    expect(res.status).toBe(201);
    const mine = await as(m.token).get('/api/attendance/wfh/my?status=approved');
    expect(mine.body.requests[0]).toMatchObject({ reviewerModel: 'TeamMember', reason: 'Assigned by Ada Admin', isAssigned: true });
  });

  it('TC-WFH-022 @smoke a half-day assignment counts 0.5 and a person can have morning + afternoon from different admins', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const am = await assignWfh(owner.token, { memberIds: [m.id], startDate: WED, isHalfDay: true, halfDayPeriod: 'morning' });
    expect(am.status).toBe(201);
    expect(am.body.totalDays).toBe(0.5);
    expect((await assignWfh(owner.token, { memberIds: [m.id], startDate: WED, isHalfDay: true, halfDayPeriod: 'afternoon' })).status).toBe(201);
    expect((await assignWfh(owner.token, { memberIds: [m.id], startDate: WED, isHalfDay: true, halfDayPeriod: 'morning' })).status).toBe(409);
  });

  it('TC-WFH-023 @smoke someone who ALREADY checked in today is switched to WFH when assigned for today', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '09:00'));
    expect((await as(m.token).patch('/api/attendance/checkin')).body.attendance.status).toBe('present');
    await assignWfh(owner.token, { memberIds: [m.id], startDate: WED }).then((r) => expect(r.status).toBe(201));
    expect((await as(m.token).get('/api/attendance/today')).body.attendance.status).toBe('wfh');
  });

  it('TC-WFH-024 @regression validation: past dates, nobody selected, a stranger from another workspace, bad dates', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const other = await createOwner();
    const stranger = await createMember(other);
    expect((await assignWfh(owner.token, { memberIds: [m.id], startDate: '2026-06-01' })).body.message).toBe('WFH cannot be assigned for past dates');
    expect((await assignWfh(owner.token, { memberIds: [], startDate: WED })).body.message).toBe('Select at least one person');
    expect((await assignWfh(owner.token, { memberIds: [m.id], startDate: 'tomorrow' })).status).toBe(400);
    const foreign = await assignWfh(owner.token, { memberIds: [stranger.id], startDate: WED });
    expect(foreign.status).toBe(409);
    expect(foreign.body.skipped[0]).toMatchObject({ memberId: stranger.id, reason: 'Not an active member of this workspace' });
  });

  it('TC-WFH-025 @regression only owner/Admin may assign or read the calendar; a suspended member cannot be assigned', async () => {
    const owner = await createOwner();
    const plain = await createMember(owner);
    const away = await createMember(owner, { status: 'suspended' });
    expect((await assignWfh(plain.token, { memberIds: [plain.id], startDate: WED })).status).toBe(403);
    expect((await as(plain.token).get('/api/attendance/wfh/calendar?from=2026-06-01&to=2026-06-30')).status).toBe(403);
    expect((await api().post('/api/attendance/wfh/assign').send({ memberIds: [plain.id], startDate: WED })).status).toBe(401);
    const res = await assignWfh(owner.token, { memberIds: [away.id], startDate: WED });
    expect(res.status).toBe(409);
    expect(res.body.skipped[0].reason).toBe('Not an active member of this workspace');
  });

  it('TC-WFH-026 @smoke approving a request for TODAY after the person has already checked in switches their day to WFH', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '09:00'));
    expect((await as(m.token).patch('/api/attendance/checkin')).body.attendance.status).toBe('present');

    const sub = await wfh(m.token, WED, WED);
    expect(sub.status).toBe(201);
    expect((await as(m.token).get('/api/attendance/today')).body.attendance.status).toBe('present'); // still pending
    await as(owner.token).patch(`/api/attendance/wfh/${sub.body.wfhRequest._id}/approve`).send({}).expect(200);
    expect((await as(m.token).get('/api/attendance/today')).body.attendance.status).toBe('wfh');
  });

  it('TC-WFH-027 @smoke approving a request for ANOTHER day leaves today as it was', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    freezeTime(ist(WED, '09:00'));
    await as(m.token).patch('/api/attendance/checkin').expect(201);
    const sub = await wfh(m.token, '2026-06-12', '2026-06-12');
    await as(owner.token).patch(`/api/attendance/wfh/${sub.body.wfhRequest._id}/approve`).send({}).expect(200);
    expect((await as(m.token).get('/api/attendance/today')).body.attendance.status).toBe('present');
  });

  it('TC-WFH-028 @smoke WFH days follow each person\'s own shift: a 6-day-shift member can be given a Saturday, a Mon–Fri member cannot', async () => {
    const owner = await createOwner();
    const weekday = await createMember(owner, { name: 'Ravi' });
    const sixDay = await createMember(owner, { name: 'Zoe' });
    const shift = await as(owner.token).post('/api/shifts').send({ name: 'Six day', startTime: '09:00', endTime: '18:00', workDays: [1, 2, 3, 4, 5, 6] }).expect(201);
    await as(owner.token).patch(`/api/shifts/assign/${sixDay.id}`).send({ shiftId: shift.body.shift._id }).expect(200);

    // the calendar names the people whose days off differ from the workspace default
    const cal = await as(owner.token).get('/api/attendance/wfh/calendar');
    expect(cal.body.weeklyOffDays).toEqual([0, 6]);
    expect(cal.body.memberWeeklyOff).toEqual({ [sixDay.id]: [0] });

    // Saturday 13 Jun: only Zoe works it
    const res = await assignWfh(owner.token, { memberIds: [weekday.id, sixDay.id], startDate: '2026-06-13' });
    expect(res.status).toBe(201);
    expect(res.body.assigned.map((a: any) => [a.name, a.totalDays])).toEqual([['Zoe', 1]]);
    expect(res.body.skipped).toEqual([{ memberId: weekday.id, name: 'Ravi', reason: 'No working day for their shift in those dates' }]);

    // …and the members' own requests agree
    expect((await wfh(weekday.token, '2026-06-20', '2026-06-20')).status).toBe(400);
    const own = await wfh(sixDay.token, '2026-06-20', '2026-06-20');
    expect(own.status).toBe(201);
    expect(own.body.wfhRequest.totalDays).toBe(1);
  });

  it('TC-WFH-029 @regression one Mon–Sun assignment gives each person their own number of days', async () => {
    const owner = await createOwner();
    const weekday = await createMember(owner, { name: 'Ravi' });
    const sixDay = await createMember(owner, { name: 'Zoe' });
    const shift = await as(owner.token).post('/api/shifts').send({ name: 'Six day', startTime: '09:00', endTime: '18:00', workDays: [1, 2, 3, 4, 5, 6] }).expect(201);
    await as(owner.token).patch(`/api/shifts/assign/${sixDay.id}`).send({ shiftId: shift.body.shift._id }).expect(200);
    const res = await assignWfh(owner.token, { memberIds: [weekday.id, sixDay.id], startDate: '2026-06-15', endDate: '2026-06-21' });
    expect(Object.fromEntries(res.body.assigned.map((a: any) => [a.name, a.totalDays]))).toEqual({ Ravi: 5, Zoe: 6 });
    expect(res.body.totalDays).toBe(6);
  });

  it('TC-WFH-011 @smoke morning + afternoon on one day coexist; the same half twice, or a half over a full day, is a 409', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    expect((await half(m.token, '2026-06-10', 'morning')).status).toBe(201);
    expect((await half(m.token, '2026-06-10', 'afternoon')).status).toBe(201);
    expect((await half(m.token, '2026-06-10', 'morning')).status).toBe(409);
    expect((await wfh(m.token, '2026-06-10', '2026-06-10')).status).toBe(409);
    expect((await half(m.token, '2026-06-11', 'afternoon')).status).toBe(201);
    expect((await wfh(m.token, '2026-06-11', '2026-06-11')).status).toBe(409);
  });

  it.each([
    [{ isHalfDay: true, startDate: '2026-06-10', reason: 'x' }, 'halfDayPeriod must be "morning" or "afternoon" for a half-day request'],
    [{ isHalfDay: true, halfDayPeriod: 'morning', startDate: '2026-06-10', endDate: '2026-06-11', reason: 'x' }, 'A half-day request must be on a single day (startDate === endDate)'],
    [{ isHalfDay: true, halfDayPeriod: 'morning', startDate: '2026-06-13', reason: 'x' }, 'Selected date range has no working days'],
  ])('TC-WFH-012 half-day validation %j', async (body, message) => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const res = await as(m.token).post('/api/attendance/wfh/request').send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-WFH-013 @smoke an admin raises ONE person\'s limit; it shows on their settings and lets them submit, others stay on the default', async () => {
    const owner = await createOwner();
    const a = await createMember(owner);
    const b = await createMember(owner);
    await as(owner.token).put('/api/attendance/wfh/settings').send({ maxDaysPerRequest: 2 }).expect(200);

    expect((await as(a.token).get('/api/attendance/wfh/settings')).body).toMatchObject({ effectiveMaxDaysPerRequest: 2, hasCustomLimit: false });
    expect((await wfh(a.token, '2026-06-15', '2026-06-17')).status).toBe(400); // 3 days > 2

    const set = await as(owner.token).put(`/api/attendance/wfh/limits/${a.id}`).send({ maxDaysPerRequest: 4 });
    expect(set.status).toBe(200);
    expect(set.body.member).toMatchObject({ customLimit: 4, effectiveLimit: 4 });
    expect((await as(a.token).get('/api/attendance/wfh/settings')).body).toMatchObject({ effectiveMaxDaysPerRequest: 4, hasCustomLimit: true });
    expect((await wfh(a.token, '2026-06-15', '2026-06-17')).status).toBe(201);

    // b is untouched
    expect((await as(b.token).get('/api/attendance/wfh/settings')).body).toMatchObject({ effectiveMaxDaysPerRequest: 2, hasCustomLimit: false });
    expect((await wfh(b.token, '2026-06-15', '2026-06-17')).status).toBe(400);

    const list = (await as(owner.token).get('/api/attendance/wfh/limits')).body;
    expect(list.defaultMaxDaysPerRequest).toBe(2);
    expect(list.members.find((x: any) => x._id === a.id)).toMatchObject({ customLimit: 4, effectiveLimit: 4 });
    expect(list.members.find((x: any) => x._id === b.id)).toMatchObject({ customLimit: null, effectiveLimit: 2 });

    // null puts a back on the default
    await as(owner.token).put(`/api/attendance/wfh/limits/${a.id}`).send({ maxDaysPerRequest: null }).expect(200);
    expect((await as(a.token).get('/api/attendance/wfh/settings')).body).toMatchObject({ effectiveMaxDaysPerRequest: 2, hasCustomLimit: false });
  });

  it('TC-WFH-014 @regression only owner/Admin may read or change personal limits; bad values and foreign members are refused', async () => {
    const owner = await createOwner();
    const a = await createMember(owner);
    const other = await createOwner();
    const stranger = await createMember(other);
    expect((await as(a.token).get('/api/attendance/wfh/limits')).status).toBe(403);
    expect((await as(a.token).put(`/api/attendance/wfh/limits/${a.id}`).send({ maxDaysPerRequest: 9 })).status).toBe(403);
    for (const bad of [0, 366, 2.5, '5']) {
      expect((await as(owner.token).put(`/api/attendance/wfh/limits/${a.id}`).send({ maxDaysPerRequest: bad })).status).toBe(400);
    }
    expect((await as(owner.token).put(`/api/attendance/wfh/limits/${stranger.id}`).send({ maxDaysPerRequest: 3 })).status).toBe(404);
  });
});
