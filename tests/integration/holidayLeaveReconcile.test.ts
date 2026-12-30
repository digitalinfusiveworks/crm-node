/**
 * Declaring, moving or removing a holiday re-counts the leave that spans it:
 * approved leave is shortened and the days refunded to the balance; a
 * one-day leave on the new holiday is cancelled; removing the holiday adds
 * the day back to pending leave; weekly-off days are ignored.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { freezeTime, unfreezeTime, ist } from '../helpers/clock';
import LeaveBalance from '../../src/models/LeaveBalance';
import LeaveRequest from '../../src/models/LeaveRequest';

afterEach(() => unfreezeTime());

async function workspace() {
  freezeTime(ist('2026-06-08', '10:00')); // Monday
  const owner = await createOwner();
  const type = (await as(owner.token).post('/api/leaves/types').send({ name: 'Casual Leave', daysPerYear: 6 })).body.leaveType;
  const member = await createMember(owner, { reportingManager: owner.id, reportingManagerModel: 'User' });
  await LeaveBalance.create({ workspaceId: owner.id, teamMemberId: member.id, leaveTypeId: type._id, year: 2026, allocated: 6, carriedOver: 0, used: 0 });
  const apply = (body: any) => as(member.token).post('/api/leaves/request').send({ reason: 'Trip', leaveTypeId: type._id, ...body });
  return { owner, member, type, apply };
}
const balance = async (memberId: string) => (await LeaveBalance.findOne({ teamMemberId: memberId }))!.used;

describe('Holidays ↔ leave reconciliation', () => {
  it('TC-HOLREC-001 @smoke a new holiday inside approved leave shortens it and refunds the day', async () => {
    const { owner, member, apply } = await workspace();
    const req = await apply({ startDate: '2026-06-10', endDate: '2026-06-12' });
    expectStatus(req, 201);
    expectStatus(await as(owner.token).patch(`/api/leaves/${req.body.leaveRequest._id}/approve`).send({}), 200);
    expect(await balance(member.id)).toBe(3);
    const h = await as(owner.token).post('/api/holidays').send({ date: '2026-06-11', name: 'Local festival' });
    expectStatus(h, 201);
    const lr = await LeaveRequest.findById(req.body.leaveRequest._id);
    expect(lr!.totalDays).toBe(2);
    expect(await balance(member.id)).toBe(2);
  });

  it('TC-HOLREC-002 @regression a one-day leave on the new holiday is cancelled; removing the holiday restores pending leave', async () => {
    const { owner, apply } = await workspace();
    const one = await apply({ startDate: '2026-06-15', endDate: '2026-06-15' });
    const pending = await apply({ startDate: '2026-06-17', endDate: '2026-06-18' });
    expectStatus(one, 201);
    expectStatus(pending, 201);
    const h1 = await as(owner.token).post('/api/holidays').send({ date: '2026-06-15', name: 'Bank holiday' });
    expect((await LeaveRequest.findById(one.body.leaveRequest._id))!.status).toBe('cancelled');
    const h2 = await as(owner.token).post('/api/holidays').send({ date: '2026-06-17', name: 'Half-week off' });
    expect((await LeaveRequest.findById(pending.body.leaveRequest._id))!.totalDays).toBe(1);
    expectStatus(await as(owner.token).delete(`/api/holidays/${h2.body.holiday._id}`), 200);
    expect((await LeaveRequest.findById(pending.body.leaveRequest._id))!.totalDays).toBe(2);
    const moved = await as(owner.token).put(`/api/holidays/${h1.body.holiday._id}`).send({ date: '2026-06-18' });
    expectStatus(moved, 200);
    expect((await LeaveRequest.findById(pending.body.leaveRequest._id))!.totalDays).toBe(1);
  });

  it('TC-HOLREC-003 @regression a holiday on a weekly-off day changes nothing; half-day leave on a holiday is cancelled', async () => {
    const { owner, apply } = await workspace();
    const span = await apply({ startDate: '2026-06-19', endDate: '2026-06-22' }); // Fri → Mon
    const half = await apply({ startDate: '2026-06-24', endDate: '2026-06-24', isHalfDay: true, halfDayPeriod: 'morning' });
    expectStatus(span, 201);
    expectStatus(half, 201);
    const before = (await LeaveRequest.findById(span.body.leaveRequest._id))!.totalDays;
    await as(owner.token).post('/api/holidays').send({ date: '2026-06-21', name: 'Sunday event' });
    expect((await LeaveRequest.findById(span.body.leaveRequest._id))!.totalDays).toBe(before);
    await as(owner.token).post('/api/holidays').send({ date: '2026-06-24', name: 'Midweek holiday' });
    expect((await LeaveRequest.findById(half.body.leaveRequest._id))!.status).toBe('cancelled');
  });
});
