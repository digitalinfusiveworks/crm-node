/**
 * Leave counts working days by each person's OWN shift: someone on a Mon–Sat shift works Saturdays, so a Saturday
 * of leave is a day of leave, a Fri→Mon request costs them 3 days (2 for a Mon–Fri colleague), and a Saturday
 * holiday gives them a day back. Everyone without a shift of their own still follows the workspace default.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { freezeTime, unfreezeTime, ist } from '../helpers/clock';
import LeaveBalance from '../../src/models/LeaveBalance';
import LeaveRequest from '../../src/models/LeaveRequest';

afterEach(() => unfreezeTime());

// 2026: Fri 12 Jun · Sat 13 · Sun 14 · Mon 15
const FRI = '2026-06-12', SAT = '2026-06-13', MON = '2026-06-15';

async function workspace() {
  freezeTime(ist('2026-06-08', '10:00')); // Monday
  const owner = await createOwner();
  const type = (await as(owner.token).post('/api/leaves/types').send({ name: 'Casual Leave', daysPerYear: 12 })).body.leaveType;
  const mk = async (name: string) => {
    const m = await createMember(owner, { name, reportingManager: owner.id, reportingManagerModel: 'User' });
    await LeaveBalance.create({ workspaceId: owner.id, teamMemberId: m.id, leaveTypeId: type._id, year: 2026, allocated: 12, carriedOver: 0, used: 0 });
    return m;
  };
  const weekday = await mk('Ravi');   // follows the workspace default (Mon–Fri)
  const sixDay = await mk('Zoe');     // works Mon–Sat
  const shift = await as(owner.token).post('/api/shifts').send({ name: 'Six day', startTime: '09:00', endTime: '18:00', workDays: [1, 2, 3, 4, 5, 6] }).expect(201);
  await as(owner.token).patch(`/api/shifts/assign/${sixDay.id}`).send({ shiftId: shift.body.shift._id }).expect(200);
  const apply = (m: { token: string }, body: object) => as(m.token).post('/api/leaves/request').send({ reason: 'Trip', leaveTypeId: type._id, ...body });
  const approve = (id: string) => as(owner.token).patch(`/api/leaves/${id}/approve`).send({}).expect(200);
  return { owner, type, weekday, sixDay, apply, approve };
}
const used = async (memberId: string) => (await LeaveBalance.findOne({ teamMemberId: memberId }))!.used;

describe('Leave follows each person\'s own shift', () => {
  it('TC-LEAVE-SH-001 @smoke a Mon–Sat person can take a Saturday as leave; a Mon–Fri person cannot', async () => {
    const { weekday, sixDay, apply } = await workspace();
    const ok = await apply(sixDay, { startDate: SAT, endDate: SAT });
    expectStatus(ok, 201);
    expect(ok.body.leaveRequest.totalDays).toBe(1);

    const no = await apply(weekday, { startDate: SAT, endDate: SAT });
    expectStatus(no, 400);
    expect(no.body.message).toBe('Selected date range has no working days');
  });

  it('TC-LEAVE-SH-002 @smoke Fri → Mon is 3 days for the Mon–Sat person and 2 for the Mon–Fri one', async () => {
    const { weekday, sixDay, apply } = await workspace();
    expect((await apply(sixDay, { startDate: FRI, endDate: MON })).body.leaveRequest.totalDays).toBe(3);
    expect((await apply(weekday, { startDate: FRI, endDate: MON })).body.leaveRequest.totalDays).toBe(2);
  });

  it('TC-LEAVE-SH-003 @smoke approving charges the balance by THEIR days: 3 and 2', async () => {
    const { weekday, sixDay, apply, approve } = await workspace();
    await approve((await apply(sixDay, { startDate: FRI, endDate: MON })).body.leaveRequest._id);
    await approve((await apply(weekday, { startDate: FRI, endDate: MON })).body.leaveRequest._id);
    expect(await used(sixDay.id)).toBe(3);
    expect(await used(weekday.id)).toBe(2);
  });

  it('TC-LEAVE-SH-004 @smoke a Saturday holiday gives a day back to the Mon–Sat person only — for the Mon–Fri person Saturday was never counted', async () => {
    const { owner, weekday, sixDay, apply, approve } = await workspace();
    const a = (await apply(sixDay, { startDate: FRI, endDate: MON })).body.leaveRequest._id;
    const b = (await apply(weekday, { startDate: FRI, endDate: MON })).body.leaveRequest._id;
    await approve(a); await approve(b);
    expect([await used(sixDay.id), await used(weekday.id)]).toEqual([3, 2]);

    await as(owner.token).post('/api/holidays').send({ date: SAT, name: 'Local festival' }).expect(201);

    expect((await LeaveRequest.findById(a))!.totalDays).toBe(2);   // Fri + Mon
    expect((await LeaveRequest.findById(b))!.totalDays).toBe(2);   // unchanged
    expect([await used(sixDay.id), await used(weekday.id)]).toEqual([2, 2]); // one day handed back, none for Ravi
  });

  it('TC-LEAVE-SH-005 @smoke the admin\'s "used in period" figures count each person by their shift', async () => {
    const { owner, weekday, sixDay, apply, approve } = await workspace();
    await approve((await apply(sixDay, { startDate: FRI, endDate: MON })).body.leaveRequest._id);
    await approve((await apply(weekday, { startDate: FRI, endDate: MON })).body.leaveRequest._id);
    const res = await as(owner.token).get('/api/leaves/balances').query({ from: '2026-06-01', to: '2026-06-30', year: 2026 });
    expectStatus(res, 200);
    const usedIn = (id: string) => res.body.members.find((m: any) => String(m.member._id) === id).totals.usedInPeriod;
    expect(usedIn(sixDay.id)).toBe(3);
    expect(usedIn(weekday.id)).toBe(2);
  });

  it('TC-LEAVE-SH-006 @smoke one person\'s history lists the Saturday for the Mon–Sat person, not for the other', async () => {
    const { owner, weekday, sixDay, apply, approve } = await workspace();
    await approve((await apply(sixDay, { startDate: FRI, endDate: MON })).body.leaveRequest._id);
    await approve((await apply(weekday, { startDate: FRI, endDate: MON })).body.leaveRequest._id);
    const detail = (id: string) => as(owner.token).get(`/api/leaves/member/${id}`).query({ from: '2026-06-01', to: '2026-06-30' });
    const z = await detail(sixDay.id);
    const r = await detail(weekday.id);
    expect(z.body.requests[0].dates).toEqual([FRI, SAT, MON]);
    expect(z.body.summary.approvedDays).toBe(3);
    expect(r.body.requests[0].dates).toEqual([FRI, MON]);
    expect(r.body.summary.approvedDays).toBe(2);
  });

  it('TC-LEAVE-SH-007 @regression with no shift of their own a person follows the workspace default — nothing changed for them', async () => {
    const { owner, type, apply } = await workspace();
    const plain = await createMember(owner, { reportingManager: owner.id, reportingManagerModel: 'User' });
    await LeaveBalance.create({ workspaceId: owner.id, teamMemberId: plain.id, leaveTypeId: type._id, year: 2026, allocated: 12, carriedOver: 0, used: 0 });
    expect((await apply(plain, { startDate: FRI, endDate: MON })).body.leaveRequest.totalDays).toBe(2);
    expectStatus(await apply(plain, { startDate: '2026-06-20', endDate: '2026-06-21' }), 400); // a plain weekend
  });
});
