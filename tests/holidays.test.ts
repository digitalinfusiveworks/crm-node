import test from 'node:test';
import assert from 'node:assert/strict';
import Holiday from '../src/models/Holiday';
import LeaveRequest from '../src/models/LeaveRequest';
import LeaveBalance from '../src/models/LeaveBalance';
import User from '../src/models/User';
import Shift from '../src/models/Shift';
import * as shift from '../src/controllers/shift';
import * as notifications from '../src/services/notificationService';
import { countWorkingDays, workingDateKeys } from '../src/utils/workingDays';
import { istDayStart, istDateKey, startOfISTDay, addDaysToDateKey } from '../src/utils/istDate';
import { isValidDateKey, holidayDateFromKey, reconcileLeaveForHoliday, getHolidayMap } from '../src/services/holidayService';
import { listHolidays, createHoliday, updateHoliday, deleteHoliday } from '../src/controllers/holidays';
import { buildAttendanceDayBreakdown } from '../src/controllers/attendance';
import { submitLeaveRequest } from '../src/controllers/leave';
import { DEFAULT_ATTENDANCE_SETTINGS } from '../src/utils/attendanceStatus';
import EarnedLeaveDeduction from '../src/models/EarnedLeaveDeduction';

// No database here: declaring a holiday also looks up absence deductions for that day, and there are none.
(EarnedLeaveDeduction as any).find = async () => [];

// Holidays — a holiday is not a working day, so leave on it is never wasted.
// Pure rules first, then every endpoint branch with the models stubbed.

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const ME = '66f1bbbbbbbbbbbbbbbbbbbb';
const HID = '66f1cccccccccccccccccccc';
const MEMBER = '66f1dddddddddddddddddddd';
const LTYPE = '66f1eeeeeeeeeeeeeeeeeeee';

const day = (y: number, m: number, d: number) => istDayStart(y, m - 1, d); // IST midnight
const SAT_SUN = [0, 6];

function chain(result: any) {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'populate']) p[m] = () => p;
  return p;
}
function mockRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}
const ownerReq = (extra: Record<string, any> = {}): any => ({ workspaceId: WS, userId: ME, accountType: 'owner', query: {}, body: {}, params: {}, ...extra });
const holidayRow = (over: Record<string, any> = {}) => ({
  _id: HID, workspaceId: WS, dateKey: '2026-11-11', date: day(2026, 11, 11), name: 'Diwali', description: '', isDeleted: false, ...over,
});

// ── Pure rules ───────────────────────────────────────────────────────────────

test('countWorkingDays: with no holidays it is the same as before (weekly offs only)', () => {
  // Mon 9 Nov → Sun 15 Nov 2026 = 5 weekdays
  assert.equal(countWorkingDays(day(2026, 11, 9), day(2026, 11, 15), SAT_SUN), 5);
});

test('countWorkingDays: a holiday inside the range is not counted, so the leave is not wasted', () => {
  const holidays = new Map([['2026-11-11', { name: 'Diwali' }]]); // Wednesday
  assert.equal(countWorkingDays(day(2026, 11, 9), day(2026, 11, 13), SAT_SUN, holidays), 4);
});

test('countWorkingDays: a holiday on a weekly off is not subtracted twice; a Set works too', () => {
  const sat = new Set(['2026-11-14']); // Saturday — already a weekly off
  assert.equal(countWorkingDays(day(2026, 11, 9), day(2026, 11, 15), SAT_SUN, sat), 5);
});

test('countWorkingDays: a range that is only holidays + weekend counts zero', () => {
  const holidays = new Map([['2026-11-13', { name: 'Bhai Dooj' }]]); // Friday
  assert.equal(countWorkingDays(day(2026, 11, 13), day(2026, 11, 15), SAT_SUN, holidays), 0);
});

test('workingDateKeys: lists exactly the days countWorkingDays counts', () => {
  const holidays = new Map([['2026-11-11', { name: 'Diwali' }]]);
  const keys = workingDateKeys(day(2026, 11, 9), day(2026, 11, 13), SAT_SUN, holidays);
  assert.deepEqual(keys, ['2026-11-09', '2026-11-10', '2026-11-12', '2026-11-13']);
  assert.equal(keys.length, countWorkingDays(day(2026, 11, 9), day(2026, 11, 13), SAT_SUN, holidays));
});

test('isValidDateKey: only real YYYY-MM-DD calendar dates', () => {
  assert.equal(isValidDateKey('2026-11-11'), true);
  for (const bad of ['2026-02-31', '2026-13-01', '11-11-2026', '2026-1-1', '', null, undefined, 20261111, 'tomorrow']) {
    assert.equal(isValidDateKey(bad as any), false, String(bad));
  }
});

test('holidayDateFromKey: matches the IST-midnight convention attendance and leave use', () => {
  const d = holidayDateFromKey('2026-11-11');
  assert.equal(d.getTime(), startOfISTDay(new Date('2026-11-11')).getTime());
  assert.equal(istDateKey(d), '2026-11-11');
});

// ── Attendance calendar ──────────────────────────────────────────────────────

function breakdown(over: Record<string, any> = {}) {
  return buildAttendanceDayBreakdown({
    from: day(2026, 11, 9), to: day(2026, 11, 13),
    workDays: [1, 2, 3, 4, 5], leaveDateKeys: new Set(), records: [],
    settings: DEFAULT_ATTENDANCE_SETTINGS, todayIST: day(2026, 11, 30), ...over,
  });
}

test('attendance breakdown: a holiday is its own status, named, and never counted absent', () => {
  const holidays = new Map([['2026-11-11', { name: 'Diwali' }]]);
  const { days, summary } = breakdown({ holidays });
  const h = days.find((d) => d.date === '2026-11-11')!;
  assert.equal(h.status, 'holiday');
  assert.equal(h.holidayName, 'Diwali');
  // 5 weekdays, 1 holiday → 4 scheduled, all 4 absent (no records) — NOT 5
  assert.equal(summary.scheduledDays, 4);
  assert.equal(summary.daysAbsent, 4);
});

test('attendance breakdown: a holiday wins over approved leave for that day', () => {
  const { days } = breakdown({ holidays: new Map([['2026-11-11', { name: 'Diwali' }]]), leaveDateKeys: new Set(['2026-11-10', '2026-11-11']) });
  assert.equal(days.find((d) => d.date === '2026-11-10')!.status, 'leave');
  assert.equal(days.find((d) => d.date === '2026-11-11')!.status, 'holiday');
});

test('attendance breakdown: someone who works on a holiday keeps their punch details but is not "scheduled"', () => {
  const rec = { date: day(2026, 11, 11), checkIn: new Date('2026-11-11T04:00:00Z'), checkOut: new Date('2026-11-11T12:00:00Z'), hoursWorked: 8, dayStatus: 'present', isLate: false, status: 'present' };
  const { days, summary } = breakdown({ holidays: new Map([['2026-11-11', { name: 'Diwali' }]]), records: [rec] });
  const h = days.find((d) => d.date === '2026-11-11')!;
  assert.equal(h.status, 'holiday');
  assert.equal(h.hoursWorked, 8);
  assert.equal(summary.scheduledDays, 4);
});

test('attendance breakdown: without holidays nothing changes', () => {
  const { days, summary } = breakdown();
  assert.ok(days.every((d) => d.status !== 'holiday'));
  assert.equal(summary.scheduledDays, 5);
});

// ── Holiday API ──────────────────────────────────────────────────────────────

test('GET /holidays: defaults to the current year, shapes rows, 403 for platform users with no workspace', async (t) => {
  const find = t.mock.method(Holiday, 'find', () => chain([holidayRow()]));
  let res = mockRes();
  await listHolidays(ownerReq({ query: { year: '2026' } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.holidays, [{ _id: HID, date: '2026-11-11', weekday: 3, name: 'Diwali', type: 'gazetted', description: '' }]);
  const q = find.mock.calls[0].arguments[0] as any;
  assert.equal(q.workspaceId, WS);
  assert.equal(q.date.$gte.getTime(), holidayDateFromKey('2026-01-01').getTime());
  assert.equal(q.date.$lte.getTime(), holidayDateFromKey('2026-12-31').getTime());

  res = mockRes();
  await listHolidays(ownerReq({ workspaceId: undefined }), res);
  assert.equal(res.statusCode, 403);
});

test('GET /holidays: bad year / half-given or reversed range are 400s', async () => {
  for (const query of [{ year: 'abc' }, { year: '1999' }, { from: '2026-01-01' }, { from: '2026-02-31', to: '2026-03-01' }, { from: '2026-05-02', to: '2026-05-01' }]) {
    const res = mockRes();
    await listHolidays(ownerReq({ query }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(query));
  }
});

test('POST /holidays: the type must be gazetted or flexi; a flexi day changes no booked leave', async (t) => {
  const create = t.mock.method(Holiday, 'create', async (d: any) => ({ _id: HID, ...d }));
  let res = mockRes();
  await createHoliday(ownerReq({ body: { date: '2026-01-13', name: 'Lohri', type: 'optional' } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(create.mock.callCount(), 0);

  res = mockRes();
  await createHoliday(ownerReq({ body: { date: '2026-01-13', name: 'Lohri', type: 'flexi' } }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.holiday.type, 'flexi');
  assert.deepEqual(res.body.leaveAdjustments, { adjusted: 0, cancelled: 0, refundedDays: 0 });
});

test('POST /holidays: validates date/name/description before touching the DB', async (t) => {
  const create = t.mock.method(Holiday, 'create', async () => ({}));
  for (const body of [{}, { date: '2026-02-31', name: 'X' }, { date: '2026-11-11', name: '  ' }, { date: '2026-11-11', name: 'x'.repeat(101) }, { date: '2026-11-11', name: 'X', description: 'd'.repeat(301) }]) {
    const res = mockRes();
    await createHoliday(ownerReq({ body }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal(create.mock.callCount(), 0);
});

test('POST /holidays: saves with IST-midnight date, reconciles leave, reports what changed', async (t) => {
  const create = t.mock.method(Holiday, 'create', async (doc: any) => ({ ...doc, _id: HID }));
  t.mock.method(shift, 'getWorkspaceWeeklyOffDays', async () => SAT_SUN);
  t.mock.method(LeaveRequest, 'find', async () => []);
  const res = mockRes();
  await createHoliday(ownerReq({ body: { date: '2026-11-11', name: ' Diwali ', description: ' Festival ' } }), res);
  assert.equal(res.statusCode, 201);
  const arg = create.mock.calls[0].arguments[0] as any;
  assert.equal(arg.workspaceId, WS);
  assert.equal(arg.dateKey, '2026-11-11');
  assert.equal(arg.name, 'Diwali');
  assert.equal(arg.description, 'Festival');
  assert.equal(arg.date.getTime(), holidayDateFromKey('2026-11-11').getTime());
  assert.equal(res.body.holiday.date, '2026-11-11');
  assert.deepEqual(res.body.leaveAdjustments, { adjusted: 0, cancelled: 0, refundedDays: 0 });
});

test('POST /holidays: a second holiday on the same date is a 409', async (t) => {
  t.mock.method(Holiday, 'create', async () => { throw Object.assign(new Error('dup'), { code: 11000 }); });
  const res = mockRes();
  await createHoliday(ownerReq({ body: { date: '2026-11-11', name: 'Diwali' } }), res);
  assert.equal(res.statusCode, 409);
});

test('POST /holidays: the holiday is still saved (201) even if the leave recount blows up', async (t) => {
  t.mock.method(Holiday, 'create', async (doc: any) => ({ ...doc, _id: HID }));
  t.mock.method(shift, 'getWorkspaceWeeklyOffDays', async () => { throw new Error('boom'); });
  t.mock.method(console, 'error', () => {});
  const res = mockRes();
  await createHoliday(ownerReq({ body: { date: '2026-11-11', name: 'Diwali' } }), res);
  assert.equal(res.statusCode, 201);
});

test('PUT /holidays/:id: edits name only without touching leave; unknown / bad id → 404; empty name → 400', async (t) => {
  const row: any = { ...holidayRow(), save: async function () { return this; } };
  t.mock.method(Holiday, 'findOne', async () => row);
  const rec = t.mock.method(LeaveRequest, 'find', async () => []);
  let res = mockRes();
  await updateHoliday(ownerReq({ params: { id: HID }, body: { name: ' Deepavali ' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.holiday.name, 'Deepavali');
  assert.equal(rec.mock.callCount(), 0, 'no leave recount when the date did not move');

  res = mockRes();
  await updateHoliday(ownerReq({ params: { id: HID }, body: { name: '  ' } }), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await updateHoliday(ownerReq({ params: { id: 'nope' }, body: { name: 'A' } }), res);
  assert.equal(res.statusCode, 404);
  t.mock.method(Holiday, 'findOne', async () => null);
  res = mockRes();
  await updateHoliday(ownerReq({ params: { id: HID }, body: { name: 'A' } }), res);
  assert.equal(res.statusCode, 404);
});

test('PUT /holidays/:id: moving the date recounts leave for both the old and the new date', async (t) => {
  const row: any = { ...holidayRow(), save: async function () { return this; } };
  t.mock.method(Holiday, 'findOne', async () => row);
  t.mock.method(shift, 'getWorkspaceWeeklyOffDays', async () => SAT_SUN);
  const find = t.mock.method(LeaveRequest, 'find', async () => []);
  const res = mockRes();
  await updateHoliday(ownerReq({ params: { id: HID }, body: { date: '2026-11-12' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.holiday.date, '2026-11-12');
  assert.equal(find.mock.callCount(), 2);
  assert.deepEqual((find.mock.calls[0].arguments[0] as any).status.$in, ['pending'], 'old date: only pending is recounted');
  assert.deepEqual((find.mock.calls[1].arguments[0] as any).status.$in, ['pending', 'approved'], 'new date: approved leave is refunded too');
  t.mock.method(Holiday, 'findOne', async () => { throw Object.assign(new Error('dup'), { code: 11000 }); });
  const r2 = mockRes();
  await updateHoliday(ownerReq({ params: { id: HID }, body: { date: '2026-11-13' } }), r2);
  assert.equal(r2.statusCode, 409);
});

test('DELETE /holidays/:id: soft-deletes inside the workspace; unknown → 404', async (t) => {
  const upd = t.mock.method(Holiday, 'findOneAndUpdate', async () => holidayRow());
  t.mock.method(shift, 'getWorkspaceWeeklyOffDays', async () => SAT_SUN);
  t.mock.method(LeaveRequest, 'find', async () => []);
  let res = mockRes();
  await deleteHoliday(ownerReq({ params: { id: HID } }), res);
  assert.equal(res.statusCode, 200);
  const [filter, update] = upd.mock.calls[0].arguments as any[];
  assert.equal(filter.workspaceId, WS);
  assert.equal(update.$set.isDeleted, true);

  t.mock.method(Holiday, 'findOneAndUpdate', async () => null);
  res = mockRes();
  await deleteHoliday(ownerReq({ params: { id: HID } }), res);
  assert.equal(res.statusCode, 404);
  res = mockRes();
  await deleteHoliday(ownerReq({ params: { id: 'zzz' } }), res);
  assert.equal(res.statusCode, 404);
});

// ── Leave reconcile: "leave must not be wasted" ──────────────────────────────

function leaveDoc(over: Record<string, any> = {}) {
  const d: any = {
    _id: '66f1111111111111111111aa', workspaceId: WS, requestedBy: MEMBER, leaveTypeId: LTYPE, isLWP: false,
    startDate: day(2026, 11, 9), endDate: day(2026, 11, 13), isHalfDay: false, totalDays: 5, status: 'approved', reviewNote: null,
    saved: 0, async save() { this.saved += 1; return this; }, ...over,
  };
  return d;
}
/**
 * Each request is recounted by its OWNER's shift, so the recount asks which shift each requester is on.
 * `members` says that (default: everyone follows the workspace default, i.e. has no shift of their own);
 * `shifts` are the shift rows those members point at.
 */
function stubShifts(t: any, requests: any[], members?: Array<{ _id: string; shiftId: string | null }>, shifts: any[] = []) {
  t.mock.method(TeamMember, 'find', () => chain(members ?? requests.map((r) => ({ _id: r.requestedBy, shiftId: null }))));
  t.mock.method(Shift, 'find', () => chain(shifts));
}
function stubReconcile(t: any, requests: any[], balance: any, holidays: string[], members?: Array<{ _id: string; shiftId: string | null }>, shifts: any[] = []) {
  t.mock.method(shift, 'getWorkspaceWeeklyOffDays', async () => SAT_SUN);
  stubShifts(t, requests, members, shifts);
  t.mock.method(LeaveRequest, 'find', async () => requests);
  t.mock.method(LeaveBalance, 'findOne', async () => balance);
  t.mock.method(Holiday, 'find', () => chain(holidays.map((k) => ({ dateKey: k, name: 'Diwali' }))));
  const notify = t.mock.method(notifications, 'createActivityNotification', async () => null);
  return notify;
}
const balanceDoc = (used: number) => ({ used, saved: 0, async save() { this.saved += 1; return this; } });
const reconcile = (mode: 'added' | 'removed') =>
  reconcileLeaveForHoliday({ workspaceId: WS, dateKey: '2026-11-11', holidayName: 'Diwali', mode, actorId: ME });

test('reconcile (added): an approved week of leave gets the holiday day back in the balance', async (t) => {
  const req = leaveDoc();
  const bal = balanceDoc(5);
  const notify = stubReconcile(t, [req], bal, ['2026-11-11']);
  const out = await reconcile('added');
  assert.equal(req.totalDays, 4);
  assert.equal(req.status, 'approved');
  assert.equal(bal.used, 4);
  assert.deepEqual(out, { adjusted: 1, cancelled: 0, refundedDays: 1 });
  assert.equal(notify.mock.callCount(), 1);
  assert.equal((notify.mock.calls[0].arguments[0] as any).baseRecipientIds[0], MEMBER);
});

test('reconcile (added): a pending request is shortened but no balance is touched', async (t) => {
  const req = leaveDoc({ status: 'pending' });
  const bal = balanceDoc(0);
  stubReconcile(t, [req], bal, ['2026-11-11']);
  const out = await reconcile('added');
  assert.equal(req.totalDays, 4);
  assert.equal(bal.saved, 0);
  assert.deepEqual(out, { adjusted: 1, cancelled: 0, refundedDays: 0 });
});

test('reconcile (added): leave that was only the holiday is cancelled and fully refunded', async (t) => {
  const req = leaveDoc({ startDate: day(2026, 11, 11), endDate: day(2026, 11, 11), totalDays: 1 });
  const bal = balanceDoc(3);
  stubReconcile(t, [req], bal, ['2026-11-11']);
  const out = await reconcile('added');
  assert.equal(req.status, 'cancelled');
  assert.match(req.reviewNote, /Diwali is a holiday/);
  assert.equal(bal.used, 2);
  assert.deepEqual(out, { adjusted: 0, cancelled: 1, refundedDays: 1 });
});

test('reconcile (added): a half-day on the new holiday is cancelled and 0.5 returned', async (t) => {
  const req = leaveDoc({ startDate: day(2026, 11, 11), endDate: day(2026, 11, 11), isHalfDay: true, totalDays: 0.5 });
  const bal = balanceDoc(2);
  stubReconcile(t, [req], bal, ['2026-11-11']);
  const out = await reconcile('added');
  assert.equal(req.status, 'cancelled');
  assert.equal(bal.used, 1.5);
  assert.equal(out.refundedDays, 0.5);
});

test('reconcile (added): Leave Without Pay is shortened but there is no balance to refund; used never goes below 0', async (t) => {
  const lwp = leaveDoc({ isLWP: true, leaveTypeId: null });
  const bal = balanceDoc(0);
  stubReconcile(t, [lwp], bal, ['2026-11-11']);
  let out = await reconcile('added');
  assert.equal(lwp.totalDays, 4);
  assert.equal(bal.saved, 0);
  assert.equal(out.refundedDays, 0);

  const paid = leaveDoc();
  const tiny = balanceDoc(0.5);
  stubReconcile(t, [paid], tiny, ['2026-11-11']);
  out = await reconcile('added');
  assert.equal(tiny.used, 0);
});

// Mon 9 → Mon 16 Nov 2026 spans the weekend of Sat 14 / Sun 15
const weekAndAHalf = (over: Record<string, any> = {}) => leaveDoc({ startDate: day(2026, 11, 9), endDate: day(2026, 11, 16), ...over });

test('reconcile: a holiday on a weekly off changes nothing for someone ON that default shift (it was never counted for them)', async (t) => {
  const req = weekAndAHalf({ totalDays: 6 }); // Mon–Fri + Mon; the weekend never counted
  const bal = balanceDoc(6);
  const notify = stubReconcile(t, [req], bal, ['2026-11-14']); // Saturday becomes a holiday
  const out = await reconcileLeaveForHoliday({ workspaceId: WS, dateKey: '2026-11-14', holidayName: 'Sat', mode: 'added' });
  assert.deepEqual(out, { adjusted: 0, cancelled: 0, refundedDays: 0 });
  assert.equal(req.saved, 0);
  assert.equal(req.totalDays, 6);
  assert.equal(bal.used, 6);
  assert.equal(notify.mock.callCount(), 0);
});

test('reconcile: …but the SAME Saturday holiday gives a day back to someone on a Mon–Sat shift, for whom it was a working day', async (t) => {
  const req = weekAndAHalf({ totalDays: 7 }); // Mon–Sat + Mon on their shift
  const bal = balanceDoc(7);
  const notify = stubReconcile(t, [req], bal, ['2026-11-14'],
    [{ _id: MEMBER, shiftId: 's6' }], [{ _id: 's6', workDays: [1, 2, 3, 4, 5, 6] }]);
  const out = await reconcileLeaveForHoliday({ workspaceId: WS, dateKey: '2026-11-14', holidayName: 'Sat', mode: 'added' });
  assert.equal(req.totalDays, 6);
  assert.equal(bal.used, 6);
  assert.deepEqual(out, { adjusted: 1, cancelled: 0, refundedDays: 1 });
  assert.equal(notify.mock.callCount(), 1);
});

test('reconcile: two people, one holiday — only the one who works that day is adjusted', async (t) => {
  const OTHER = '66f1ffffffffffffffffffff';
  const sixDay = weekAndAHalf({ totalDays: 7 });
  const weekday = weekAndAHalf({ requestedBy: OTHER, totalDays: 6 });
  stubReconcile(t, [sixDay, weekday], balanceDoc(7), ['2026-11-14'],
    [{ _id: MEMBER, shiftId: 's6' }, { _id: OTHER, shiftId: null }], [{ _id: 's6', workDays: [1, 2, 3, 4, 5, 6] }]);
  const out = await reconcileLeaveForHoliday({ workspaceId: WS, dateKey: '2026-11-14', holidayName: 'Sat', mode: 'added' });
  assert.equal(sixDay.saved, 1);
  assert.equal(weekday.saved, 0);
  assert.equal(out.adjusted, 1);
});

test('reconcile (removed): pending leave gets its day back; approved leave is never re-charged', async (t) => {
  const pending = leaveDoc({ status: 'pending', totalDays: 4 });
  const find = t.mock.method(LeaveRequest, 'find', async () => [pending]);
  t.mock.method(shift, 'getWorkspaceWeeklyOffDays', async () => SAT_SUN);
  stubShifts(t, [pending]);
  t.mock.method(LeaveBalance, 'findOne', async () => { throw new Error('balance must not be touched'); });
  t.mock.method(Holiday, 'find', () => chain([])); // holiday already removed
  t.mock.method(notifications, 'createActivityNotification', async () => null);
  const out = await reconcile('removed');
  assert.deepEqual((find.mock.calls[0].arguments[0] as any).status.$in, ['pending']);
  assert.equal(pending.totalDays, 5);
  assert.deepEqual(out, { adjusted: 1, cancelled: 0, refundedDays: 0 });
});

test('reconcile: a failing notification never undoes the leave adjustment', async (t) => {
  const req = leaveDoc();
  stubReconcile(t, [req], balanceDoc(5), ['2026-11-11']);
  t.mock.method(notifications, 'createActivityNotification', async () => { throw new Error('smtp down'); });
  t.mock.method(console, 'error', () => {});
  const out = await reconcile('added');
  assert.equal(req.totalDays, 4);
  assert.equal(out.adjusted, 1);
});

test('getHolidayMap: keyed by YYYY-MM-DD so it can be handed straight to countWorkingDays', async (t) => {
  t.mock.method(Holiday, 'find', () => chain([{ dateKey: '2026-11-11', name: 'Diwali' }]));
  const map = await getHolidayMap(WS, day(2026, 11, 1), day(2026, 11, 30));
  assert.equal(map.get('2026-11-11')?.name, 'Diwali');
  assert.equal(map.has('2026-11-12'), false);
});

// ── Leave request submission ─────────────────────────────────────────────────

/** First upcoming Mon–Fri date (IST), at least `minAhead` days out, as YYYY-MM-DD. */
function futureWeekday(minAhead = 7): string {
  let key = addDaysToDateKey(istDateKey(new Date()), minAhead);
  for (;;) {
    const wd = new Date(`${key}T00:00:00Z`).getUTCDay();
    if (wd >= 1 && wd <= 5) return key;
    key = addDaysToDateKey(key, 1);
  }
}

test('submit leave: a half-day on a holiday is refused and names the holiday', async (t) => {
  const key = futureWeekday();
  t.mock.method(User, 'findById', () => chain({ attendanceSettings: { minimumHalfDayHours: 4 } }));
  t.mock.method(shift, 'getWorkspaceWeeklyOffDays', async () => SAT_SUN);
  t.mock.method(TeamMember, 'find', () => chain([])); // the applicant has no shift of their own → the workspace default
  t.mock.method(Holiday, 'find', () => chain([{ dateKey: key, name: 'Founders Day' }]));
  const res = mockRes();
  await submitLeaveRequest(ownerReq({ accountType: 'member', body: { leaveTypeId: LTYPE, startDate: key, endDate: key, isHalfDay: true, halfDayPeriod: 'morning', reason: 'x' } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /Founders Day/);
});

test('submit leave: a range that is only a holiday has no working days (400), instead of costing a day', async (t) => {
  const key = futureWeekday();
  t.mock.method(User, 'findById', () => chain({ attendanceSettings: { minimumHalfDayHours: 4 } }));
  t.mock.method(shift, 'getWorkspaceWeeklyOffDays', async () => SAT_SUN);
  t.mock.method(TeamMember, 'find', () => chain([])); // the applicant has no shift of their own → the workspace default
  t.mock.method(Holiday, 'find', () => chain([{ dateKey: key, name: 'Founders Day' }]));
  const res = mockRes();
  await submitLeaveRequest(ownerReq({ accountType: 'member', body: { leaveTypeId: LTYPE, startDate: key, endDate: key, reason: 'x' } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /only covers weekly offs and holidays/);
});

// ── Admin leave overview ─────────────────────────────────────────────────────

import TeamMember from '../src/models/TeamMember';
import Attendance from '../src/models/Attendance';
import { getLeaveOverview } from '../src/controllers/leave';

test('leave overview: on a holiday, members who did not check in are "day off", not absent', async (t) => {
  const key = futureWeekday(3);
  const members = [{ _id: 'm1', name: 'Asha' }, { _id: 'm2', name: 'Ravi' }];
  t.mock.method(TeamMember, 'find', () => chain(members));
  t.mock.method(LeaveRequest, 'find', () => chain([]));
  t.mock.method(Attendance, 'find', () => chain([{ teamMemberId: 'm1', isLate: false, checkIn: new Date(), status: 'present' }]));
  t.mock.method(Holiday, 'find', () => chain([{ dateKey: key, name: 'Founders Day' }]));
  const res = mockRes();
  await getLeaveOverview(ownerReq({ query: { date: key } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.holiday, { name: 'Founders Day' });
  assert.equal(res.body.summary.absent, 0);
  assert.equal(res.body.summary.dayOff, 1);
  assert.equal(res.body.summary.present, 1);          // someone who worked is still present
  assert.equal(res.body.dayOff[0].member.name, 'Ravi');
});

test('leave overview: on a normal day a missing check-in is still absent', async (t) => {
  const key = futureWeekday(3);
  t.mock.method(TeamMember, 'find', () => chain([{ _id: 'm2', name: 'Ravi' }]));
  t.mock.method(LeaveRequest, 'find', () => chain([]));
  t.mock.method(Attendance, 'find', () => chain([]));
  t.mock.method(Holiday, 'find', () => chain([]));
  const res = mockRes();
  await getLeaveOverview(ownerReq({ query: { date: key } }), res);
  assert.equal(res.body.holiday, null);
  assert.equal(res.body.summary.absent, 1);
  assert.equal(res.body.summary.dayOff, 0);
});
