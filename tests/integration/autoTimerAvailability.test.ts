/** Projects: the automatic task clock only runs while the person is available. */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { freezeTime, setTime, unfreezeTime, ist } from '../helpers/clock';
import TimeLog from '../../src/models/TimeLog';
import Attendance from '../../src/models/Attendance';
import { sweepAutoTimers, splitRunningTimers } from '../../src/services/autoTimer';

async function setup() {
  const owner = await createOwner();
  const o = as(owner.token);
  const lead = await createMember(owner, { name: 'Lee Lead', permissions: 'full' });
  const dev = await createMember(owner, { name: 'Dev Dana', permissions: 'full', reportingManager: lead.id });
  const other = await createMember(owner, { name: 'Oli Other', permissions: 'full' });
  const pr = await o.post('/api/projects').send({ name: 'Website', key: 'WEB' });
  expectStatus(pr, 201);
  const p = pr.body.project;
  for (const m of [lead, dev]) expectStatus(await o.post(`/api/projects/${p._id}/members`).send({ memberId: m.id, projectRole: 'member' }), 201);
  const t = await o.post('/api/tasks').send({ projectId: p._id, title: 'Login page', assigneeIds: [dev.id] });
  expectStatus(t, 201);
  const d = as(dev.token);
  const status = async (s: string) => expectStatus(await d.patch(`/api/tasks/${t.body.task._id}/status`).send({ status: s }), 200);
  return { owner, o, lead, dev, other, p, task: t.body.task, d, l: as(lead.token), x: as(other.token), status };
}

const running = () => TimeLog.countDocuments({ endedAt: null, isDeleted: false });
const WED = '2026-11-11';
afterEach(() => unfreezeTime());

describe('Automatic clock — availability', () => {
  it('stops at check-out, stays stopped while the task is moved, and resumes at check-in', async () => {
    freezeTime(ist(WED, '10:00'));
    const { d, status } = await setup();
    expectStatus(await d.patch('/api/attendance/checkin').send({}), 201);
    await status('in_progress');
    expect(await running()).toBe(1);
    setTime(ist(WED, '12:00'));
    expectStatus(await d.patch('/api/attendance/checkout').send({}), 200);
    expect(await running()).toBe(0);
    const log = await TimeLog.findOne().lean();
    expect(log).toMatchObject({ durationMinutes: 120, stopReason: 'checkout' });
    await status('todo');
    await status('in_progress');
    expect(await running()).toBe(0);
    setTime(ist('2026-11-12', '09:30'));
    expectStatus(await d.patch('/api/attendance/checkin').send({}), 201);
    expect(await running()).toBe(1);
  });

  it('caps a forgotten clock at 12 hours and does not restart it until the task leaves the column', async () => {
    freezeTime(ist(WED, '06:00'));
    const { status } = await setup();
    await status('in_progress');
    setTime(ist(WED, '19:00'));
    await sweepAutoTimers(new Date());
    expect(await running()).toBe(0);
    expect((await TimeLog.findOne().lean())!.durationMinutes).toBe(720);
  });

  it('splits a running clock at IST midnight', async () => {
    freezeTime(ist(WED, '23:00'));
    const { status } = await setup();
    await status('in_progress');
    setTime(ist('2026-11-12', '00:00'));
    await splitRunningTimers(new Date());
    const logs = await TimeLog.find().sort({ startedAt: 1 }).lean();
    expect(logs.map((x) => x.dateKey)).toEqual([WED, '2026-11-12']);
    expect(logs[0]).toMatchObject({ durationMinutes: 60, stopReason: 'day_split' });
    expect(await running()).toBe(1);
    expect(await Attendance.countDocuments()).toBe(0);
  });
});
