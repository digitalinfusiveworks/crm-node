/** Utility: the hand-filled timesheet — independent of Projects, private until submitted, approved by the person it was sent to. */
import { as, api, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { freezeTime, unfreezeTime, ist } from '../helpers/clock';
import Notification from '../../src/models/Notification';

async function setup() {
  freezeTime(ist('2026-11-11', '18:00'));
  const owner = await createOwner();
  const lead = await createMember(owner, { name: 'Lee Lead' });
  const dev = await createMember(owner, { name: 'Dev Dana', reportingManager: lead.id }); // no role permissions at all
  const other = await createMember(owner, { name: 'Oli Other' });
  return { owner, lead, dev, other, o: as(owner.token), l: as(lead.token), d: as(dev.token), x: as(other.token) };
}
afterEach(() => unfreezeTime());

const week = { from: '2026-11-09', to: '2026-11-15' };
const entry = { dateKey: '2026-11-11', minutes: 120, description: 'Client calls' };

describe('Utility — timesheet', () => {
  it('needs a login and validates what is typed', async () => {
    expect((await api().get('/api/timesheet').query(week)).status).toBe(401);
    const { d } = await setup();
    expect((await d.post('/api/timesheet').send({ ...entry, dateKey: '2026-11-12' })).body.field).toBe('dateKey');
    expect((await d.post('/api/timesheet').send({ ...entry, minutes: 0 })).body.field).toBe('minutes');
    expect((await d.post('/api/timesheet').send({ ...entry, description: ' ' })).body.field).toBe('description');
    expectStatus(await d.post('/api/timesheet').send({ ...entry, minutes: 1400 }), 201);
    expect((await d.post('/api/timesheet').send(entry)).body.code).toBe('DAY_FULL');
    expect((await d.get('/api/timesheet').query({ from: '2026-01-01', to: '2026-12-31' })).status).toBe(400);
  });

  it('keeps each person to their own entries', async () => {
    const { o, x, d } = await setup();
    const made = await d.post('/api/timesheet').send(entry);
    expectStatus(made, 201);
    const id = made.body.entry._id;
    for (const someone of [o, x]) {
      expect((await someone.get('/api/timesheet').query(week)).body.entries).toEqual([]);
      expect((await someone.patch(`/api/timesheet/${id}`).send({ minutes: 1 })).status).toBe(404);
      expect((await someone.delete(`/api/timesheet/${id}`)).status).toBe(404);
    }
    // A draft is nobody else's business, not even the owner's.
    expect((await o.get('/api/timesheet/review')).body.entries).toEqual([]);
    const sheet = (await d.get('/api/timesheet').query(week)).body;
    expect(sheet).toMatchObject({ totalMinutes: 120, submittable: true });
    expect(sheet.dayTotals['2026-11-11']).toBe(120);
    const csv = await d.get('/api/timesheet/export').query(week);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('Client calls');
  });

  it('goes to the reporting manager, comes back with a reason, and is then approved', async () => {
    const { o, l, x, d, dev, lead } = await setup();
    const id = (await d.post('/api/timesheet').send(entry)).body.entry._id;
    expectStatus(await d.post('/api/timesheet/submit').send(week), 200);
    expect(await Notification.countDocuments({ recipientIds: lead.id, 'meta.event': 'utility_timesheet_submitted' })).toBe(1);
    expect((await d.patch(`/api/timesheet/${id}`).send({ minutes: 60 })).body.code).toBe('ENTRY_LOCKED');
    expect((await d.delete(`/api/timesheet/${id}`)).body.code).toBe('ENTRY_LOCKED');

    expect((await x.get('/api/timesheet/review')).body.entries).toEqual([]);
    expect((await x.get('/api/timesheet/review/summary')).body).toEqual({ waiting: 0, canReview: false });
    expect((await x.patch('/api/timesheet/review').send({ ids: [id], decision: 'approved' })).status).toBe(404);
    expect((await d.patch('/api/timesheet/review').send({ ids: [id], decision: 'approved' })).status).toBe(404);
    expect((await l.get('/api/timesheet/review/summary')).body).toEqual({ waiting: 1, canReview: true });
    expect((await l.get('/api/timesheet/review')).body.entries[0].person.name).toBe('Dev Dana');
    expect((await o.get('/api/timesheet/review')).body.entries).toHaveLength(1);

    expect((await l.patch('/api/timesheet/review').send({ ids: [id], decision: 'rejected' })).status).toBe(400);
    expectStatus(await l.patch('/api/timesheet/review').send({ ids: [id], decision: 'rejected', note: 'Split it' }), 200);
    expect(await Notification.countDocuments({ recipientIds: dev.id, 'meta.event': 'utility_timesheet_rejected' })).toBe(1);
    const fixed = await d.patch(`/api/timesheet/${id}`).send({ minutes: 90 });
    expect(fixed.body.entry).toMatchObject({ status: 'draft', minutes: 90, reviewNote: null });
    expectStatus(await d.post('/api/timesheet/submit').send(week), 200);
    expectStatus(await l.patch('/api/timesheet/review').send({ ids: [id], decision: 'approved' }), 200);
    expect((await d.get('/api/timesheet').query(week)).body.entries[0].status).toBe('approved');
    expect((await d.post('/api/timesheet/submit').send(week)).body.code).toBe('NOTHING_TO_SUBMIT');
  });

  it('keeps the notes written for the reviewer and says who has it', async () => {
    const { l, d } = await setup();
    expect((await d.post('/api/timesheet').send({ ...entry, notes: 'x'.repeat(2001) })).body.field).toBe('notes');
    expectStatus(await d.post('/api/timesheet').send({ ...entry, notes: 'Client wants a follow-up on Friday' }), 201);

    const options = (await d.get('/api/timesheet/reviewers')).body;
    expect(options.reviewers.map((r: any) => r.label)).toEqual(['Your manager', 'Owner']);
    expect(options.defaultId).toBe(options.reviewers[0].id);

    expect((await d.post('/api/timesheet/submit').send(week)).body).toMatchObject({ status: 'submitted', reviewerName: 'Lee Lead' });
    expect((await d.get('/api/timesheet').query(week)).body.entries[0]).toMatchObject({ status: 'submitted', reviewerName: 'Lee Lead', autoApproved: false });
    const waiting = (await l.get('/api/timesheet/review')).body.entries[0];
    expect(waiting.notes).toBe('Client wants a follow-up on Friday');
    expectStatus(await l.patch('/api/timesheet/review').send({ ids: [waiting._id], decision: 'approved' }), 200);
    expect((await d.get('/api/timesheet').query(week)).body.entries[0]).toMatchObject({ status: 'approved', reviewerName: 'Lee Lead' });
    expect((await d.get('/api/timesheet/export').query(week)).text).toContain('follow-up on Friday');
  });

  it('only sends it to someone who may review it', async () => {
    const { d, other, dev } = await setup();
    await d.post('/api/timesheet').send(entry);
    for (const reviewerId of [other.id, dev.id]) {
      expect((await d.post('/api/timesheet/submit').send({ ...week, reviewerId })).status).toBe(400);
    }
    expect((await d.get('/api/timesheet').query(week)).body.entries[0].status).toBe('draft');
  });

  it("never approves the owner's own time by itself: the owner picks a senior", async () => {
    const { o, l, x, lead } = await setup();
    await o.post('/api/timesheet').send(entry);
    expect((await o.post('/api/timesheet/submit').send(week)).body.code).toBe('REVIEWER_REQUIRED');
    expectStatus(await o.post('/api/timesheet/submit').send({ ...week, reviewerId: lead.id }), 200);
    expect((await o.get('/api/timesheet').query(week)).body.entries[0]).toMatchObject({ status: 'submitted', reviewerName: 'Lee Lead' });
    expect((await x.get('/api/timesheet/review')).body.entries).toEqual([]);
    expect((await l.get('/api/timesheet/review/summary')).body).toEqual({ waiting: 1, canReview: true });
    const id = (await l.get('/api/timesheet/review')).body.entries[0]._id;
    expect((await o.patch('/api/timesheet/review').send({ ids: [id], decision: 'approved' })).status).toBe(404);
    expectStatus(await l.patch('/api/timesheet/review').send({ ids: [id], decision: 'approved' }), 200);
  });

  it('says so when there is nobody to review', async () => {
    freezeTime(ist('2026-11-11', '18:00'));
    const solo = as((await createOwner()).token);
    await solo.post('/api/timesheet').send(entry);
    expect((await solo.post('/api/timesheet/submit').send(week)).body.code).toBe('NO_REVIEWER');
    expect((await solo.get('/api/timesheet').query(week)).body.entries[0].status).toBe('draft');
  });
});
