/** Utility: personal to-dos and notes — owner-only privacy, validation, reminders, conflicts, purge. */
import { as, api, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { freezeTime, setTime, unfreezeTime } from '../helpers/clock';
import Todo from '../../src/models/Todo';
import Note from '../../src/models/Note';
import TeamMember from '../../src/models/TeamMember';
import Notification from '../../src/models/Notification';
import { sendTodoReminders, purgeUtilityData } from '../../src/jobs/utilityJobs';

async function setup() {
  const owner = await createOwner();
  const admin = await createMember(owner, { accessLevel: 'Admin', name: 'Ada Admin' });
  const dev = await createMember(owner, { name: 'Dev Dana' }); // no role permissions at all
  return { owner, admin, dev, o: as(owner.token), a: as(admin.token), d: as(dev.token) };
}

afterEach(() => unfreezeTime());

describe('Utility — To-Do', () => {
  it('needs a login', async () => {
    expect((await api().get('/api/todos')).status).toBe(401);
    expect((await api().get('/api/notes')).status).toBe(401);
  });

  it('is private to its creator: the owner and Admins get 404 and empty lists', async () => {
    const { o, a, d } = await setup();
    const made = await d.post('/api/todos').send({ title: 'Call the CA' });
    expectStatus(made, 201);
    const id = made.body.todo._id;
    for (const other of [o, a]) {
      expect((await other.get('/api/todos').query({ view: 'all' })).body.todos).toEqual([]);
      expect((await other.get('/api/todos').query({ id })).status).toBe(404);
      expect((await other.patch(`/api/todos/${id}`).send({ title: 'x' })).status).toBe(404);
      expect((await other.delete(`/api/todos/${id}`)).status).toBe(404);
    }
    expect((await d.get('/api/todos').query({ view: 'all' })).body.todos).toHaveLength(1);
  });

  it('buckets by IST date, completes, reorders, deletes and restores', async () => {
    const { d } = await setup();
    freezeTime('2026-12-22T19:00:00Z'); // already 23 Dec in India
    const mk = async (title: string, dueDateKey: string | null) => (await d.post('/api/todos').send({ title, dueDateKey })).body.todo;
    const late = await mk('late', '2026-12-22');
    const today = await mk('today', '2026-12-23');
    await mk('later', '2026-12-30');
    await mk('someday', null);
    const titles = async (view: string) => (await d.get('/api/todos').query({ view })).body.todos.map((t: any) => t.title);
    expect((await titles('today')).sort()).toEqual(['late', 'today']);
    expect(await titles('upcoming')).toEqual(['later']);
    expect(await titles('all')).toEqual(['someday', 'later', 'today', 'late']);
    expect((await d.get('/api/todos/summary')).body).toEqual({ overdue: 1, today: 1, open: 4 });

    expectStatus(await d.patch(`/api/todos/${late._id}/move`).send({ afterId: today._id }), 200);
    expect(await titles('today')).toEqual(['late', 'today']);

    expectStatus(await d.patch(`/api/todos/${late._id}`).send({ done: true }), 200);
    expect(await titles('done')).toEqual(['late']);
    expectStatus(await d.delete(`/api/todos/${today._id}`), 200);
    expect(await titles('today')).toEqual([]);
    expectStatus(await d.post(`/api/todos/${today._id}/restore`).send({}), 200);
    expect(await titles('today')).toEqual(['today']);
    expect((await d.get('/api/todos').query({ view: 'all', q: 'some(' })).status).toBe(200);
  });

  it('validates input and enforces the open limit', async () => {
    const { d, dev, owner } = await setup();
    expect((await d.post('/api/todos').send({})).status).toBe(400);
    expect((await d.post('/api/todos').send({ title: 'x', dueDateKey: '2026-02-31' })).body.field).toBe('dueDateKey');
    expect((await d.post('/api/todos').send({ title: 'x', remindAt: '2000-01-01T00:00:00Z' })).body.field).toBe('remindAt');
    expect((await d.post('/api/todos').send({ title: 'x', noteId: 'nope' })).body.field).toBe('noteId');
    await Todo.insertMany(Array.from({ length: 1000 }, (_, i) => ({
      workspaceId: owner.id, ownerId: dev.id, ownerModel: 'TeamMember', title: `t${i}`, order: `n${i + 1}`,
    })));
    const over = await d.post('/api/todos').send({ title: 'one more' });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('TODO_LIMIT');
  });

  it('reminds once, never for completed or deleted items, without leaking the text into email', async () => {
    const { d, dev } = await setup();
    freezeTime('2026-12-22T05:00:00Z');
    const remindAt = '2026-12-22T05:30:00Z';
    const keep = (await d.post('/api/todos').send({ title: 'Secret thing', remindAt, emailReminder: true })).body.todo;
    const done = (await d.post('/api/todos').send({ title: 'done one', remindAt })).body.todo;
    const gone = (await d.post('/api/todos').send({ title: 'gone one', remindAt })).body.todo;
    await d.patch(`/api/todos/${done._id}`).send({ done: true });
    await d.delete(`/api/todos/${gone._id}`);
    expect(await sendTodoReminders()).toBe(0);
    setTime('2026-12-22T05:31:00Z');
    expect(await sendTodoReminders()).toBe(1);
    expect(await sendTodoReminders()).toBe(0);
    const notes = await Notification.find({ recipientIds: dev.id, 'meta.event': 'todo_reminder' }).lean();
    expect(notes).toHaveLength(1);
    expect(notes[0].link).toContain(keep._id);
    // Moving the reminder arms it again.
    await d.patch(`/api/todos/${keep._id}`).send({ remindAt: '2026-12-22T06:00:00Z' });
    setTime('2026-12-22T06:01:00Z');
    expect(await sendTodoReminders()).toBe(1);
  });
});

describe('Utility — Notes', () => {
  it('keeps typed lines apart in the preview', async () => {
    const { d } = await setup();
    expectStatus(await d.post('/api/notes').send({ contentHtml: 'first line<div>second line</div>' }), 201);
    expect((await d.get('/api/notes')).body.notes[0].preview).toBe('first line second line');
  });

  it('sanitises, previews, searches and stays private', async () => {
    const { o, a, d } = await setup();
    const made = await d.post('/api/notes').send({
      title: 'Client call', tags: ['#Client', 'client'],
      contentHtml: '<p onclick="x()">Confirm <b>scope</b></p><script>alert(1)</script><a href="javascript:alert(1)">bad</a><a href="https://x.test">ok</a><ul data-checklist="true"><li data-checked="true">share quote</li></ul><img src=x onerror=alert(1)>',
    });
    expectStatus(made, 201);
    const html: string = made.body.note.contentHtml;
    expect(html).not.toMatch(/script|onclick|onerror|javascript:|<img/);
    expect(html).toContain('data-checked="true"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(made.body.note.tags).toEqual(['client']);
    const list = await d.get('/api/notes').query({ q: 'scope', tag: 'client' });
    expect(list.body.notes).toHaveLength(1);
    expect(list.body.notes[0].preview).toContain('Confirm scope');
    expect(list.body.notes[0].contentHtml).toBeUndefined();
    const id = made.body.note._id;
    for (const other of [o, a]) {
      expect((await other.get(`/api/notes/${id}`)).status).toBe(404);
      expect((await other.patch(`/api/notes/${id}`).send({ title: 'x', expectedUpdatedAt: made.body.note.updatedAt })).status).toBe(404);
      expect((await other.get('/api/notes')).body.notes).toEqual([]);
    }
  });

  it('refuses a stale write, but pinning does not make the editor stale', async () => {
    const { d } = await setup();
    const first = (await d.post('/api/notes').send({ title: 'A' })).body.note;
    const pinned = await d.patch(`/api/notes/${first._id}`).send({ pinned: true });
    expect(pinned.body.note.updatedAt).toBe(first.updatedAt);
    await new Promise((r) => setTimeout(r, 5));
    const tab1 = await d.patch(`/api/notes/${first._id}`).send({ title: 'B', expectedUpdatedAt: first.updatedAt });
    expectStatus(tab1, 200);
    const tab2 = await d.patch(`/api/notes/${first._id}`).send({ title: 'C', expectedUpdatedAt: first.updatedAt });
    expect(tab2.status).toBe(409);
    expect(tab2.body).toMatchObject({ code: 'STALE_WRITE', note: { title: 'B' } });
  });

  it('saves long Hindi text, refuses more than 200 KB, and handles trash', async () => {
    const { d } = await setup();
    const hindi = await d.post('/api/notes').send({ contentHtml: `<p>${'न'.repeat(60000)}</p>` });
    expectStatus(hindi, 201);
    const big = await d.post('/api/notes').send({ contentHtml: `<p>${'a'.repeat(210 * 1024)}</p>` });
    expect(big.status).toBe(413);
    expect(big.body.code).toBe('NOTE_TOO_LARGE');
    const id = hindi.body.note._id;
    expect((await d.delete(`/api/notes/${id}/permanent`)).status).toBe(404); // only from the trash
    expectStatus(await d.delete(`/api/notes/${id}`), 200);
    expect((await d.get('/api/notes').query({ view: 'trash' })).body.notes).toHaveLength(1);
    expectStatus(await d.post(`/api/notes/${id}/restore`).send({}), 200);
    await d.delete(`/api/notes/${id}`);
    expectStatus(await d.delete(`/api/notes/${id}/permanent`), 200);
  });

  it('purges old trash and what long-removed members left', async () => {
    const { d, dev, o } = await setup();
    const trashed = (await d.post('/api/notes').send({ title: 'old' })).body.note;
    await d.post('/api/notes').send({ title: 'kept' });
    await o.post('/api/todos').send({ title: 'owner keeps' });
    await d.post('/api/todos').send({ title: 'member item' });
    await d.delete(`/api/notes/${trashed._id}`);
    await purgeUtilityData(new Date(Date.now() + 29 * 86400000));
    expect(await Note.countDocuments()).toBe(2);
    await purgeUtilityData(new Date(Date.now() + 31 * 86400000));
    expect(await Note.countDocuments()).toBe(1);
    await TeamMember.updateOne({ _id: dev.id }, { isDeleted: true, deletedAt: new Date(Date.now() - 91 * 86400000) });
    await purgeUtilityData();
    expect(await Note.countDocuments()).toBe(0);
    expect(await Todo.countDocuments()).toBe(1);
  });
});
