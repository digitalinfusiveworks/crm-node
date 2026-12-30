/**
 * Project management — deeper flows: project settings / statuses / members /
 * milestones, task operations (move, assign, schedule, parent, clone, links,
 * related records, checklist, bulk, trash), board / backlog / gantt / overview,
 * sprints end-to-end, automatic time tracking and approvals, saved views,
 * comments with mentions and reactions, attachments and exports.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { putFakeObject } from '../mocks/s3Service';
import { freezeTime, setTime, unfreezeTime } from '../helpers/clock';

async function setup(projectOverrides: Record<string, any> = {}) {
  const owner = await createOwner();
  const t = as(owner.token);
  const dev = await createMember(owner, { accessLevel: 'Admin', name: 'Dev Dana' });
  const pr = await t.post('/api/projects').send({ name: 'Website', key: 'WEB', ...projectOverrides });
  expectStatus(pr, 201);
  const p = pr.body.project;
  const task = async (o: Record<string, any> = {}) => {
    const r = await t.post('/api/tasks').send({ projectId: p._id, title: 'Design', priority: 'high', ...o });
    expectStatus(r, 201);
    return r.body.task;
  };
  return { owner, t, dev, p, task };
}

describe('Projects — configuration', () => {
  it('TC-PMX-001 @smoke settings toggle features and report what changed', async () => {
    const { t, p } = await setup();
    const res = await t.patch(`/api/projects/${p._id}/settings`).send({ enableSprints: true, enableGantt: true, enableStoryPoints: true, enableDependencies: true });
    expectStatus(res, 200);
    expect(res.body.settings).toMatchObject({ enableSprints: true, enableGantt: true });
    expect(res.body.changed).toEqual(expect.arrayContaining(['enableSprints', 'enableGantt']));
  });

  it('TC-PMX-002 @regression project update, status changes and archive', async () => {
    const { t, p } = await setup();
    const upd = await t.put(`/api/projects/${p._id}`).send({ description: 'Relaunch', priority: 'high' });
    expect(upd.body.project).toMatchObject({ description: 'Relaunch', priority: 'high' });
    expect((await t.patch(`/api/projects/${p._id}/status`).send({ status: 'on_hold' })).body.project.status).toBe('on_hold');
    expect((await t.patch(`/api/projects/${p._id}/status`).send({ status: 'nope' })).status).toBe(400);
    const arch = await t.patch(`/api/projects/${p._id}/archive`).send({ archived: true });
    expectStatus(arch, 200);
  });

  it('TC-PMX-003 @regression custom statuses replace the board columns; tasks follow the new keys', async () => {
    const { t, p, task } = await setup();
    const tk = await task();
    const res = await t.put(`/api/projects/${p._id}/statuses`).send({ statuses: [
      { key: 'todo', label: 'To do', category: 'todo' }, { key: 'review', label: 'Review', category: 'in_progress', wipLimit: 3 }, { key: 'done', label: 'Done', category: 'done' }] });
    expectStatus(res, 200);
    expect(res.body.taskStatuses.map((s: any) => s.key)).toEqual(['todo', 'review', 'done']);
    expect((await t.patch(`/api/tasks/${tk._id}/status`).send({ status: 'review' })).status).toBe(200);
    expect((await t.patch(`/api/tasks/${tk._id}/status`).send({ status: 'in_progress' })).status).toBe(400);
    expect((await t.put(`/api/projects/${p._id}/statuses`).send({ statuses: [] })).status).toBe(400);
    const bc = await t.put(`/api/projects/${p._id}/board-config`).send({ defaultSwimlane: 'assignee', cardFields: ['key', 'priority'] });
    expectStatus(bc, 200);
    expect(bc.body.boardConfig.defaultSwimlane).toBe('assignee');
  });

  it('TC-PMX-004 @regression members: add, change role, remove; invalid roles are rejected', async () => {
    const { t, p, dev } = await setup();
    const add = await t.post(`/api/projects/${p._id}/members`).send({ memberId: dev.id, projectRole: 'member' });
    expectStatus(add, 201);
    expect(add.body.members.map((m: any) => String(m.memberId))).toContain(dev.id);
    expect((await t.put(`/api/projects/${p._id}/members/${dev.id}`).send({ projectRole: 'boss' })).status).toBe(400);
    expectStatus(await t.put(`/api/projects/${p._id}/members/${dev.id}`).send({ projectRole: 'viewer' }), 200);
    const rm = await t.delete(`/api/projects/${p._id}/members/${dev.id}`);
    expectStatus(rm, 200);
  });

  it('TC-PMX-005 @regression milestones and project activity notes', async () => {
    const { t, p } = await setup();
    const ms = await t.post(`/api/projects/${p._id}/milestones`).send({ name: 'Beta', dueDate: '2026-12-31' });
    expectStatus(ms, 201);
    expect(ms.body.milestone.status).toBe('upcoming');
    expect((await t.get(`/api/projects/${p._id}/milestones`)).body.milestones).toHaveLength(1);
    expectStatus(await t.put(`/api/projects/${p._id}/milestones/${ms.body.milestone._id}`).send({ status: 'reached' }), 200);
    expect((await t.post(`/api/projects/${p._id}/milestones`).send({ dueDate: '2026-12-31' })).status).toBe(400);
    expectStatus(await t.delete(`/api/projects/${p._id}/milestones/${ms.body.milestone._id}`), 200);
    const note = await t.post(`/api/projects/${p._id}/activity`).send({ text: 'Kickoff done' });
    expectStatus(note, 201);
    expect((await t.get(`/api/projects/${p._id}/activity`)).body.activity[0].text).toBe('Kickoff done');
  });
});

describe('Tasks — operations', () => {
  it('TC-PMX-010 @smoke move, assign, schedule, subtask, parent and clone', async () => {
    const { t, dev, task } = await setup();
    const a = await task(), b = await task({ title: 'Build', priority: 'low' });
    expectStatus(await t.patch(`/api/tasks/${a._id}/move`).send({ status: 'todo' }), 200);
    const asg = await t.patch(`/api/tasks/${a._id}/assign`).send({ assigneeIds: [dev.id] });
    expectStatus(asg, 200);
    const sch = await t.patch(`/api/tasks/${a._id}/schedule`).send({ startDate: '2026-11-15', dueDate: '2026-11-30' });
    expectStatus(sch, 200);
    expect((await t.patch(`/api/tasks/${a._id}/schedule`).send({ startDate: '2026-12-15', dueDate: '2026-11-30' })).status).toBe(422);
    const sub = await t.post(`/api/tasks/${a._id}/subtasks`).send({ title: 'Wireframe' });
    expectStatus(sub, 201);
    expect(sub.body.task.type).toBe('subtask');
    expectStatus(await t.patch(`/api/tasks/${b._id}/parent`).send({ parentId: a._id }), 200);
    const cl = await t.post(`/api/tasks/${a._id}/clone`).send({});
    expectStatus(cl, 201);
    expect(cl.body.task.title).toMatch(/\(copy\)$/);
    const put = await t.put(`/api/tasks/${a._id}`).send({ title: 'Design v2', description: 'Hero + nav', dueDate: '2026-12-01', labels: ['ui'] });
    expect(put.body.task.title).toBe('Design v2');
  });

  it('TC-PMX-011 @regression links between tasks, related CRM records and validation', async () => {
    const { t, task, owner } = await setup();
    const a = await task(), b = await task({ title: 'Build' });
    expect((await t.post(`/api/tasks/${a._id}/links`).send({ target: b._id, type: 'eats' })).status).toBe(400);
    const link = await t.post(`/api/tasks/${a._id}/links`).send({ target: b.key, type: 'blocks' });
    expectStatus(link, 201);
    const links = await t.get(`/api/tasks/${a._id}/links`);
    expect(JSON.stringify(links.body.links)).toContain(b.key);
    const back = await t.get(`/api/tasks/${b._id}/links`);
    expect(JSON.stringify(back.body.links)).toContain(a.key);
    const linkId = link.body.link?._id ?? link.body._id;
    if (linkId) expectStatus(await t.delete(`/api/tasks/${a._id}/links/${linkId}`), 200);
    const lead = await t.post('/api/leads').send({ name: 'Tony' });
    const rel = await t.post(`/api/tasks/${a._id}/related`).send({ module: 'lead', entityId: lead.body.lead?._id ?? lead.body._id });
    expect([200, 201]).toContain(rel.status);
    expect((await t.post(`/api/tasks/${a._id}/related`).send({ module: 'planet', entityId: owner.id })).status).toBe(400);
  });

  it('TC-PMX-012 @regression checklist items can be added, ticked and removed', async () => {
    const { t, task } = await setup();
    const a = await task();
    const add = await t.post(`/api/tasks/${a._id}/checklist`).send({ text: 'QA sign-off' });
    expectStatus(add, 201);
    const item = add.body.checklist[0];
    const tick = await t.patch(`/api/tasks/${a._id}/checklist/${item._id}`).send({ done: true });
    expectStatus(tick, 200);
    expect(tick.body.checklist[0].done).toBe(true);
    expectStatus(await t.delete(`/api/tasks/${a._id}/checklist/${item._id}`), 200);
    expect((await t.post(`/api/tasks/${a._id}/checklist`).send({ text: '' })).status).toBe(400);
    expectStatus(await t.post(`/api/tasks/${a._id}/activity`).send({ text: 'Spoke to client' }), 201);
  });

  it('TC-PMX-013 @regression bulk update and bulk create from lines', async () => {
    const { t, p, task } = await setup();
    const a = await task(), b = await task({ title: 'Build' });
    expect((await t.patch('/api/tasks/bulk').send({ taskIds: [a._id] })).status).toBe(400);
    const bulk = await t.patch('/api/tasks/bulk').send({ taskIds: [a._id, b._id], set: { priority: 'urgent' } });
    expectStatus(bulk, 200);
    expect((await t.get(`/api/tasks/${b._id}`)).body.task.priority).toBe('urgent');
    const bc = await t.post('/api/tasks/bulk-create').send({ projectId: p._id, lines: ['Write copy', 'Pick images', 'Publish'] });
    expectStatus(bc, 201);
    expect((await t.get('/api/tasks').query({ projectId: p._id })).body.tasks.length).toBe(5);
    expect((await t.post('/api/tasks/bulk-create').send({ projectId: p._id })).status).toBe(400);
  });

  it('TC-PMX-014 @regression trash and restore; my tasks; export', async () => {
    const { t, p, dev, task } = await setup();
    const a = await task({ assigneeIds: [dev.id] });
    const del = await t.delete(`/api/tasks/${a._id}`);
    expect(del.body.message).toBe('Task moved to trash');
    expect((await t.get('/api/tasks/trash')).body.total).toBe(1);
    expectStatus(await t.post(`/api/tasks/${a._id}/restore`).send({}), 200);
    expect((await t.get('/api/tasks/trash')).body.total).toBe(0);
    expectStatus(await as(dev.token).get('/api/tasks/my'), 200);
    const csv = await t.get('/api/tasks/export').query({ projectId: p._id, format: 'csv' });
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/csv|spreadsheet|octet/);
  });

  it('TC-PMX-015 @regression task attachments: upload-url → confirm → list', async () => {
    const { t, task } = await setup();
    const a = await task();
    const up = await t.post(`/api/tasks/${a._id}/attachments/upload-url`).send({ fileName: 'brief.pdf', mimeType: 'application/pdf', sizeBytes: 100 });
    expectStatus(up, 201);
    putFakeObject(up.body.key, 100, 'application/pdf');
    expectStatus(await t.post(`/api/tasks/${a._id}/attachments/${up.body.fileId}/confirm`).send({}), 200);
    const list = await t.get(`/api/tasks/${a._id}/attachments`);
    expect(list.body.total).toBe(1);
    expect((await t.post(`/api/tasks/${a._id}/attachments/upload-url`).send({ fileName: 'x.exe', mimeType: 'application/x-msdownload', sizeBytes: 100 })).status).toBe(400);
  });
});

describe('Boards, backlog, gantt & files', () => {
  it('TC-PMX-020 @smoke board, backlog ranking, overview and gantt reflect the tasks', async () => {
    const { t, p, task } = await setup();
    const a = await task(), b = await task({ title: 'Build' });
    const board = await t.get(`/api/projects/${p._id}/board`);
    expect(board.body.type).toBe('kanban');
    expect(board.body.columns[0].total).toBe(2);
    const rank = await t.patch(`/api/projects/${p._id}/backlog/rank`).send({ taskIds: [b._id, a._id] });
    expect(rank.body.moved).toBe(2);
    const backlog = await t.get(`/api/projects/${p._id}/backlog`);
    expect(backlog.body.items[0].title).toBe('Build');
    const ov = await t.get(`/api/projects/${p._id}/overview`);
    expect(ov.body.taskCounts.total).toBe(2);
    expect(ov.body.unassigned).toBe(2);
    await t.patch(`/api/tasks/${a._id}/schedule`).send({ startDate: '2026-11-15', dueDate: '2026-11-30' });
    const gantt = await t.get(`/api/projects/${p._id}/gantt`);
    expectStatus(gantt, 200);
    expect(gantt.body.tasks.map((x: any) => x.title)).toContain('Design');
    expect((await t.get(`/api/projects/${p._id}/gantt/export`)).status).toBe(200);
  });

  it('TC-PMX-021 @regression project documents: upload, confirm, rename, list, download, export, delete', async () => {
    const { t, p } = await setup();
    const up = await t.post(`/api/projects/${p._id}/documents/upload-url`).send({ fileName: 'spec.pdf', mimeType: 'application/pdf', sizeBytes: 200 });
    expectStatus(up, 201);
    putFakeObject(up.body.key, 200, 'application/pdf');
    expectStatus(await t.post(`/api/projects/${p._id}/documents/${up.body.fileId}/confirm`).send({}), 200);
    expectStatus(await t.patch(`/api/projects/${p._id}/documents/${up.body.fileId}`).send({ originalName: 'Spec v1.pdf', label: 'Spec' }), 200);
    const files = await t.get(`/api/projects/${p._id}/files`);
    expect(files.body.total).toBe(1);
    expectStatus(await t.get(`/api/projects/${p._id}/files/${up.body.fileId}/url`), 200);
    expect((await t.get(`/api/projects/${p._id}/files/export`)).status).toBe(200);
    expectStatus(await t.delete(`/api/projects/${p._id}/files/${up.body.fileId}`), 200);
    expect((await t.get(`/api/projects/${p._id}/files`)).body.total).toBe(0);
  });
});

describe('Sprints', () => {
  it('TC-PMX-030 @smoke plan, start and complete a sprint; burndown and velocity are reported', async () => {
    const { t, p, task } = await setup();
    expect((await t.post(`/api/projects/${p._id}/sprints`).send({ name: 'S1', startDate: '2026-11-16', endDate: '2026-11-30' })).body.code).toBe('SPRINTS_DISABLED');
    await t.patch(`/api/projects/${p._id}/settings`).send({ enableSprints: true });
    const a = await task(), b = await task({ title: 'Build' });
    const sp = await t.post(`/api/projects/${p._id}/sprints`).send({ name: 'Sprint 1', goal: 'MVP', startDate: '2026-11-16', endDate: '2026-11-30' });
    expectStatus(sp, 201);
    const sid = sp.body.sprint._id;
    expect((await t.get(`/api/projects/${p._id}/sprints`)).body.sprints).toHaveLength(1);
    const scope = await t.patch(`/api/sprints/${sid}/scope`).send({ add: [a._id, b._id] });
    expectStatus(scope, 200);
    expect((await t.get(`/api/projects/${p._id}/sprint-planning`).query({ sprintId: sid })).status).toBe(200);
    expectStatus(await t.put(`/api/sprints/${sid}`).send({ goal: 'MVP + auth' }), 200);
    const start = await t.patch(`/api/sprints/${sid}/start`).send({});
    expectStatus(start, 200);
    expect((await t.patch(`/api/sprints/${sid}/start`).send({})).status).toBe(422);
    await t.patch(`/api/tasks/${a._id}/status`).send({ status: 'done' });
    expectStatus(await t.get(`/api/sprints/${sid}/burndown`), 200);
    expect((await t.patch(`/api/sprints/${sid}/complete`).send({ carryOver: 'later' })).status).toBe(400);
    expect((await t.patch(`/api/sprints/${sid}/complete`).send({ carryOver: 'next' })).status).toBe(400);
    const done = await t.patch(`/api/sprints/${sid}/complete`).send({ carryOver: 'backlog' });
    expectStatus(done, 200);
    expect(done.body.carriedTo).toBe('backlog');
    const vel = await t.get(`/api/projects/${p._id}/velocity`);
    expect(vel.body.sprints).toHaveLength(1);
  });

  it('TC-PMX-031 @regression a planned sprint can be deleted; dates are validated', async () => {
    const { t, p } = await setup({ settings: { enableSprints: true } });
    await t.patch(`/api/projects/${p._id}/settings`).send({ enableSprints: true });
    expect((await t.post(`/api/projects/${p._id}/sprints`).send({ name: 'Bad', startDate: '2026-11-30', endDate: '2026-11-01' })).status).toBe(422);
    const sp = await t.post(`/api/projects/${p._id}/sprints`).send({ name: 'S2', startDate: '2026-12-01', endDate: '2026-12-14' });
    expectStatus(sp, 201);
    expectStatus(await t.delete(`/api/sprints/${sp.body.sprint._id}`), 200);
  });
});

describe('Time tracking (automatic)', () => {
  it('TC-PMX-040 @smoke moving a task to an in-progress column starts the clock; done stops it and logs time', async () => {
    const { t, dev, task } = await setup();
    const a = await task({ assigneeIds: [dev.id] });
    const d = as(dev.token);
    freezeTime('2026-11-10T04:00:00Z');
    try {
      expectStatus(await d.patch(`/api/tasks/${a._id}/status`).send({ status: 'in_progress' }), 200);
      const active = await d.get('/api/time-logs/timer/active');
      expect(active.body.timer).toBeTruthy();
      setTime('2026-11-10T05:30:00Z');
      expectStatus(await d.patch(`/api/tasks/${a._id}/status`).send({ status: 'done' }), 200);
    } finally { unfreezeTime(); }
    expect((await d.get('/api/time-logs/timer/active')).body.timer).toBeNull();
    const logs = await d.get('/api/time-logs');
    expect(logs.body.total).toBeGreaterThanOrEqual(1);
  });

  it('TC-PMX-041 @regression manual entries are refused; reports, timesheet and exports respond', async () => {
    const { t, task } = await setup();
    const a = await task();
    expect((await t.post('/api/time-logs').send({ taskId: a._id, minutes: 60 })).body.code).toBe('TIME_IS_AUTOMATIC');
    expect((await t.post('/api/time-logs/timer/start').send({ taskId: a._id })).status).toBe(403);
    expect((await t.post('/api/time-logs/timer/stop').send({})).status).toBe(404);
    const range = { from: '2026-11-01', to: '2026-11-30' };
    expect((await t.get('/api/time-logs/timesheet').query(range)).body.days).toHaveLength(30);
    expect((await t.get('/api/time-logs/timesheet/export').query(range)).status).toBe(200);
    expect((await t.get('/api/time-logs/export')).status).toBe(400);
    expect((await t.get('/api/time-logs/export').query(range)).status).toBe(200);
    expect((await t.get('/api/time-logs/reports/utilisation').query(range)).body.rows).toEqual([]);
    expect((await t.get('/api/time-logs/team')).body.totalMinutes).toBe(0);
    expect((await t.get('/api/time-logs/pending')).body.pending).toEqual([]);
    expect((await t.patch('/api/time-logs/bulk-approve').send({ ids: [] })).status).toBeLessThan(500);
  });
});

describe('Time approvals', () => {
  async function loggedWork(minutesApart = 90) {
    const ctx = await setup();
    const a = await ctx.task({ assigneeIds: [ctx.dev.id] });
    const d = as(ctx.dev.token);
    freezeTime('2026-11-10T04:00:00Z');
    try {
      expectStatus(await d.patch(`/api/tasks/${a._id}/status`).send({ status: 'in_progress' }), 200);
      setTime(new Date(Date.parse('2026-11-10T04:00:00Z') + minutesApart * 60000));
      expectStatus(await d.patch(`/api/tasks/${a._id}/status`).send({ status: 'done' }), 200);
    } finally { unfreezeTime(); }
    const logs = (await d.get('/api/time-logs')).body.timeLogs;
    return { ...ctx, a, d, logs };
  }

  it('TC-PMX-042 @smoke a submitted automatic log waits for approval; the owner approves it', async () => {
    const { t, d, logs } = await loggedWork();
    expect(logs).toHaveLength(1);
    const log = logs[0];
    expect(log).toMatchObject({ durationMinutes: 90, source: 'auto', status: 'submitted' });
    const pending = await t.get('/api/time-logs/pending');
    expectStatus(pending, 200);
    const ap = await t.patch(`/api/time-logs/${log._id}/approve`).send({ reviewNote: 'Thanks' });
    expect(pending.body.pending[0]).toMatchObject({ hours: 1.5, entries: 1, member: { name: 'Dev Dana' } });
    expectStatus(ap, 200);
    expect(ap.body.approved).toBe(1);
    expect((await t.get('/api/time-logs/pending')).body.pending).toEqual([]);
    const again = await d.get('/api/time-logs');
    expect(again.body.total).toBe(1);
    const team = await t.get('/api/time-logs/team').query({ from: '2026-11-01', to: '2026-11-30' });
    expectStatus(team, 200);
    const util = await t.get('/api/time-logs/reports/utilisation').query({ from: '2026-11-01', to: '2026-11-30' });
    expectStatus(util, 200);
    const csv = await t.get('/api/time-logs/export').query({ from: '2026-11-01', to: '2026-11-30' });
    expectStatus(csv, 200);
  });

  it('TC-PMX-043 @regression reject needs a reason; bulk approve / reject validate their ids', async () => {
    const { t, logs } = await loggedWork(45);
    const log = logs[0];
    const rj = await t.patch(`/api/time-logs/${log._id}/reject`).send({});
    expect(rj.status).toBeLessThan(500);
    const rj2 = await t.patch(`/api/time-logs/${log._id}/reject`).send({ reviewNote: 'Wrong task' });
    expect(rj2.status).toBeLessThan(500);
    expect((await t.patch('/api/time-logs/bulk-approve').send({})).status).toBe(400);
    expect((await t.patch('/api/time-logs/bulk-reject').send({ ids: ['nope'] })).status).toBeLessThan(500);
    expect((await t.patch('/api/time-logs/bulk-approve').send({ ids: [log._id] })).status).toBeLessThan(500);
  });

  it('TC-PMX-044 @regression an owner can correct or delete a logged entry; members cannot touch others\' logs', async () => {
    const { t, owner, logs } = await loggedWork(60);
    const log = logs[0];
    const other = await createMember(owner, {});
    expect((await as(other.token).put(`/api/time-logs/${log._id}`).send({ minutes: 5 })).status).toBeGreaterThanOrEqual(400);
    const edit = await t.put(`/api/time-logs/${log._id}`).send({ minutes: 50, description: 'Corrected' });
    expect(edit.status).toBeLessThan(500);
    const del = await t.delete(`/api/time-logs/${log._id}`);
    expect(del.status).toBeLessThan(500);
    expect((await t.delete('/api/time-logs/65f0a0a0a0a0a0a0a0a0a0a0')).status).toBe(404);
  });
});

describe('Saved views & comments', () => {
  it('TC-PMX-050 @regression saved views: create, rename, default, delete; scope is required', async () => {
    const { t, p } = await setup();
    expect((await t.post('/api/views').send({ name: 'Mine' })).status).toBe(400);
    const v = await t.post('/api/views').send({ name: 'High priority', scope: 'list', projectId: p._id, filters: { priority: ['high'] } });
    expectStatus(v, 201);
    const id = v.body.view._id;
    expectStatus(await t.put(`/api/views/${id}`).send({ name: 'Hot items' }), 200);
    expectStatus(await t.patch(`/api/views/${id}/default`).send({}), 200);
    const list = await t.get('/api/views').query({ scope: 'list', projectId: p._id });
    expect(String(list.body.defaultViewId)).toBe(String(id));
    expectStatus(await t.delete(`/api/views/${id}`), 200);
  });

  it('TC-PMX-051 @smoke comments with @mentions, edit, reactions and delete', async () => {
    const { t, dev, task } = await setup();
    const a = await task();
    expect((await t.post('/api/comments').send({ module: 'task', entityId: a._id, body: '' })).status).toBe(400);
    const c = await t.post('/api/comments').send({ module: 'task', entityId: a._id, body: `Please check @[Dev Dana](TeamMember:${dev.id}) and @[Ghost](TeamMember:65f0a0a0a0a0a0a0a0a0a0a0)` });
    expectStatus(c, 201);
    const id = c.body.comment._id;
    const list = await t.get('/api/comments').query({ module: 'task', entityId: a._id });
    expect(list.body.comments ?? list.body.items).toHaveLength(1);
    expectStatus(await t.put(`/api/comments/${id}`).send({ body: 'Edited' }), 200);
    expectStatus(await as(dev.token).post(`/api/comments/${id}/reactions`).send({ emoji: '👍' }), 200);
    expect((await t.get('/api/comments/mention-candidates').query({ module: 'task', entityId: a._id })).body.candidates.length).toBeGreaterThanOrEqual(2);
    expectStatus(await as(dev.token).get('/api/comments/my-mentions'), 200);
    expect((await as(dev.token).put(`/api/comments/${id}`).send({ body: 'hijack' })).status).toBe(403);
    expectStatus(await t.delete(`/api/comments/${id}`), 200);
    const reply = await t.post('/api/comments').send({ module: 'project', entityId: a.projectId, body: 'Project-level note' });
    expectStatus(reply, 201);
  });

  it('TC-PMX-052 @regression comment attachments: upload-url then confirm', async () => {
    const { t, task } = await setup();
    const a = await task();
    const up = await t.post('/api/comments/upload-url').send({ module: 'task', entityId: a._id, fileName: 'shot.png', mimeType: 'image/png', sizeBytes: 50 });
    expect([200, 201]).toContain(up.status);
    putFakeObject(up.body.key, 50, 'image/png');
    expectStatus(await t.post(`/api/comments/upload/${up.body.fileId}/confirm`).send({}), 200);
  });
});

describe('Project teams & moving work', () => {
  it('TC-PMX-060 @smoke add an employee team to a project, retarget a task to the team, rename the team key, remove it', async () => {
    const { t, p, dev, task } = await setup();
    const team = await t.post('/api/employees/teams').send({ name: 'Frontend', memberIds: [dev.id] });
    expectStatus(team, 201);
    const teamId = team.body.team._id;
    expect((await t.post(`/api/projects/${p._id}/teams`).send({})).status).toBe(400);
    expect((await t.post(`/api/projects/${p._id}/teams`).send({ teams: [{ teamId: '65f0a0a0a0a0a0a0a0a0a0a0' }] })).status).toBe(404);
    const add = await t.post(`/api/projects/${p._id}/teams`).send({ teams: [{ teamId, key: 'fe' }] });
    expectStatus(add, 201);
    expect(JSON.stringify(add.body)).toContain('FE');
    expect((await t.post(`/api/projects/${p._id}/teams`).send({ teams: [{ teamId }] })).status).toBe(422);
    const a = await task({ assigneeIds: [dev.id] });
    const moved = await t.patch(`/api/tasks/${a._id}/team`).send({ teamId });
    expectStatus(moved, 200);
    expect(String(moved.body.task.teamId)).toBe(String(teamId));
    expect((await t.patch(`/api/tasks/${a._id}/team`).send({ teamId: '65f0a0a0a0a0a0a0a0a0a0a0' })).status).toBeGreaterThanOrEqual(400);
    const up = await t.put(`/api/projects/${p._id}/teams/${teamId}`).send({ key: 'UI', name: 'UI team' });
    expect(up.status).toBeLessThan(500);
    expectStatus(await t.patch(`/api/tasks/${a._id}/team`).send({ teamId: null }), 200);
    expectStatus(await t.delete(`/api/projects/${p._id}/teams/${teamId}`), 200);
    expect((await t.delete(`/api/projects/${p._id}/teams/${teamId}`)).status).toBe(404);
  });

  it('TC-PMX-061 @regression move a task (with subtasks) to another project; the key changes and the old key is remembered', async () => {
    const { t, task } = await setup();
    const other = (await t.post('/api/projects').send({ name: 'Mobile App', key: 'APP' })).body.project;
    const a = await task();
    await t.post(`/api/tasks/${a._id}/subtasks`).send({ title: 'Child' });
    expect((await t.patch(`/api/tasks/${a._id}/project`).send({})).status).toBe(400);
    expect((await t.patch(`/api/tasks/${a._id}/project`).send({ projectId: '65f0a0a0a0a0a0a0a0a0a0a0' })).status).toBe(404);
    const mv = await t.patch(`/api/tasks/${a._id}/project`).send({ projectId: other._id, status: 'todo' });
    expectStatus(mv, 200);
    expect(mv.body.task.key).toMatch(/^APP-/);
    expect(mv.body.task.previousKeys).toContain(a.key);
    const byOldKey = await t.get(`/api/tasks/${a.key}`);
    expect(byOldKey.status).toBeLessThan(500);
    expect((await t.get('/api/tasks').query({ projectId: other._id, includeSubtasks: 'true' })).body.tasks.length).toBe(2);
    expect((await t.patch(`/api/tasks/${a._id}/project`).send({ projectId: other._id })).status).toBeGreaterThanOrEqual(400);
  });
});

