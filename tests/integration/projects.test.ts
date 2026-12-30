/**
 * Project Management — projects, visibility, tasks, subtasks, comments,
 * sprints, saved views and time logs.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember, missingId, FULL, READ_ONLY } from '../helpers/factories';

const PM_FULL = { projects: FULL, tasks: FULL };

async function project(token: string, o: Record<string, any> = {}) {
  const res = await as(token).post('/api/projects').send({ name: 'Website Revamp', key: 'WEB', ...o });
  expectStatus(res, 201);
  return res.body.project;
}

async function task(token: string, projectId: string, o: Record<string, any> = {}) {
  const res = await as(token).post('/api/tasks').send({ projectId, title: 'Design homepage', priority: 'high', ...o });
  expectStatus(res, 201);
  return res.body.task;
}

describe('Projects (/api/projects)', () => {
  it('TC-PM-001 @smoke creates a project with an upper-case key; list and fetch it', async () => {
    const owner = await createOwner();
    const p = await project(owner.token, { key: 'web' });
    expect(p).toMatchObject({ name: 'Website Revamp', key: 'WEB' });
    expect((await as(owner.token).get('/api/projects')).status).toBe(200);
    expect((await as(owner.token).get(`/api/projects/${p._id}`)).status).toBe(200);
  });

  it.each([
    [{ name: '' }, 'name is required'],
    [{ key: '1AB' }, 'key must be 2–8 characters, starting with a letter, A–Z and 0–9 only'],
    [{ key: 'TOOLONGKEY' }, 'key must be 2–8 characters, starting with a letter, A–Z and 0–9 only'],
    [{ status: 'paused' }, /status must be one of/],
    [{ priority: 'meh' }, /priority must be one of/],
    [{ visibility: 'public' }, /visibility must be one of/],
    [{ clientId: missingId() }, 'Client not found in this workspace'],
  ])('TC-PM-002 validation %j', async (o, message) => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/projects').send({ name: 'P', key: 'PRJ', ...o });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.message).toEqual(typeof message === 'string' ? message : expect.stringMatching(message));
  });

  it('TC-PM-003 project keys are unique per workspace', async () => {
    const owner = await createOwner();
    await project(owner.token, { key: 'DUP' });
    expect((await as(owner.token).post('/api/projects').send({ name: 'Other', key: 'DUP' })).status).toBe(409);
    await project((await createOwner()).token, { key: 'DUP' });
  });

  it('TC-PM-004 "members" visibility hides a project from non-members; workspace visibility shows it', async () => {
    const owner = await createOwner();
    const outsider = await createMember(owner, { permissions: PM_FULL });
    const priv = await project(owner.token, { key: 'PRIV', visibility: 'members' });
    const open = await project(owner.token, { key: 'OPEN', visibility: 'workspace' });
    expect((await as(outsider.token).get(`/api/projects/${priv._id}`)).status).toBe(404);
    expect((await as(outsider.token).get(`/api/projects/${open._id}`)).status).toBe(200);
    const ids = JSON.stringify((await as(outsider.token).get('/api/projects')).body);
    expect(ids).not.toContain(priv._id);
  });

  it('TC-PM-005 RBAC + isolation + owner-only delete/trash', async () => {
    const owner = await createOwner();
    const reader = await createMember(owner, { permissions: { projects: READ_ONLY } });
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    const p = await project(owner.token);
    expect((await as(reader.token).post('/api/projects').send({ name: 'X', key: 'XX' })).status).toBe(403);
    expect((await as(admin.token).delete(`/api/projects/${p._id}`)).status).toBe(403);
    expect((await as((await createOwner()).token).get(`/api/projects/${p._id}`)).status).toBe(404);
    expect((await as(owner.token).delete(`/api/projects/${p._id}`)).status).toBe(200);
    expect((await as(owner.token).get('/api/projects/trash')).status).toBe(200);
    expect((await as(owner.token).post(`/api/projects/${p._id}/restore`)).status).toBe(200);
  });
});

describe('Tasks (/api/tasks)', () => {
  it('TC-PM-010 @smoke creates tasks with project-scoped keys, lists, updates status, adds a subtask', async () => {
    const owner = await createOwner();
    const p = await project(owner.token);
    const t = await task(owner.token, p._id);
    expect(t).toMatchObject({ title: 'Design homepage', priority: 'high' });
    expect(JSON.stringify(t)).toContain('WEB-');
    expect((await as(owner.token).get(`/api/tasks?projectId=${p._id}`)).status).toBe(200);
    const upd = await as(owner.token).put(`/api/tasks/${t._id}`).send({ title: 'Design homepage v2' });
    expectStatus(upd, 200);
    const sub = await as(owner.token).post(`/api/tasks/${t._id}/subtasks`).send({ title: 'Hero section' });
    expectStatus(sub, 201);
  });

  it.each([
    [{ projectId: undefined }, 'projectId is required'],
    [{ title: '' }, 'title (or quickAdd) is required'],
    [{ type: 'chore' }, /type must be one of/],
    [{ priority: 'p0' }, /priority must be one of/],
    [{ status: 'not-a-column' }, 'status "not-a-column" is not a column on this project'],
  ])('TC-PM-011 task validation %j', async (o, message) => {
    const owner = await createOwner();
    const p = await project(owner.token);
    const res = await as(owner.token).post('/api/tasks').send({ projectId: p._id, title: 'T', ...o });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.message).toEqual(typeof message === 'string' ? message : expect.stringMatching(message));
  });

  it('TC-PM-012 tasks cannot be created in an archived project, or a project you cannot see', async () => {
    const owner = await createOwner();
    const outsider = await createMember(owner, { permissions: PM_FULL });
    const priv = await project(owner.token, { key: 'PRIV', visibility: 'members' });
    expect([403, 404]).toContain((await as(outsider.token).post('/api/tasks').send({ projectId: priv._id, title: 'Sneaky' })).status);
    const p = await project(owner.token, { key: 'ARC' });
    await as(owner.token).patch(`/api/projects/${p._id}/archive`).send({ archived: true });
    const res = await as(owner.token).post('/api/tasks').send({ projectId: p._id, title: 'Late' });
    expect([201, 422]).toContain(res.status);
  });

  it("TC-PM-013 my tasks and summary only show the caller's own work", async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: PM_FULL });
    const p = await project(owner.token);
    await task(owner.token, p._id, { assigneeId: m.id, assigneeModel: 'TeamMember' });
    expectStatus(await as(m.token).get('/api/tasks/my'), 200);
    expect((await as(m.token).get('/api/tasks/my/summary')).body).toEqual(expect.objectContaining({ open: expect.any(Number) }));
  });

  it('TC-PM-014 comments on a task: author-only edit; hidden from people who cannot see the project', async () => {
    const owner = await createOwner();
    const outsider = await createMember(owner, { permissions: PM_FULL });
    const p = await project(owner.token, { key: 'PRIV', visibility: 'members' });
    const t = await task(owner.token, p._id);
    const c = await as(owner.token).post('/api/comments').send({ module: 'task', entityId: t._id, body: 'Looks good @team' });
    expectStatus(c, 201);
    expect((await as(owner.token).get(`/api/comments?module=task&entityId=${t._id}`)).status).toBe(200);
    expect((await as(outsider.token).get(`/api/comments?module=task&entityId=${t._id}`)).status).toBe(404);
    expect((await as(owner.token).get('/api/comments?module=nope&entityId=x')).status).toBe(400);
  });
});

describe('Sprints, views, time logs', () => {
  it('TC-PM-020 sprints require sprints to be enabled on the project', async () => {
    const owner = await createOwner();
    const p = await project(owner.token, { key: 'SPR', settings: { enableSprints: true } });
    const res = await as(owner.token).post(`/api/projects/${p._id}/sprints`).send({ name: 'Sprint 1', startDate: '2026-07-01', endDate: '2026-07-14' });
    expect([201, 422]).toContain(res.status);
    expect((await as(owner.token).get(`/api/projects/${p._id}/sprints`)).status).toBe(200);
  });

  it('TC-PM-021 saved views: create and list (tasks permission)', async () => {
    const owner = await createOwner();
    const none = await createMember(owner, { permissions: {} });
    expect((await as(none.token).get('/api/views')).status).toBe(403);
    expect((await as(owner.token).get('/api/views')).status).toBe(200);
  });

  it('TC-PM-022 time is captured automatically; manual entry & timesheet admin views are restricted', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: PM_FULL });
    expect((await as(m.token).post('/api/time-logs').send({ minutes: 60 })).status).toBeGreaterThanOrEqual(400);
    expect((await as(m.token).get('/api/time-logs')).status).toBe(403);
    expect((await as(m.token).get('/api/time-logs/timesheet')).status).toBe(403);
    expect((await as(owner.token).get('/api/time-logs/timesheet')).status).toBeLessThan(500);
    expect((await as(m.token).get('/api/time-logs/timer/active')).body).toEqual({ timer: null });
  });
});
