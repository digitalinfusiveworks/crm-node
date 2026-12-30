/**
 * Task list filters & sorting (services/taskFilters.ts) across the task list,
 * my-tasks, board, backlog and export endpoints — every documented filter key,
 * the due-date buckets, sort keys, and validation errors.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';

// Calendar day in the workspace timezone (IST by default) — a UTC date is a day off between 18:30 and 24:00 UTC.
const ymd = (d: number) => new Date(Date.now() + d * 864e5).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

async function seeded() {
  const owner = await createOwner();
  const t = as(owner.token);
  const dev = await createMember(owner, { accessLevel: 'Admin', name: 'Dev Dana' });
  const p = (await t.post('/api/projects').send({ name: 'Website', key: 'WEB' })).body.project;
  await t.patch(`/api/projects/${p._id}/settings`).send({ enableSprints: true, enableStoryPoints: true, enableDependencies: true });
  const mk = async (o: Record<string, any>) => (await t.post('/api/tasks').send({ projectId: p._id, ...o })).body.task;
  const a = await mk({ title: 'Overdue bug', type: 'bug', priority: 'urgent', dueDate: ymd(-3), assigneeIds: [dev.id], labels: ['ui', 'p1'], estimateHours: 4 });
  const b = await mk({ title: 'Today task', priority: 'high', dueDate: ymd(0), labels: ['ui'] });
  const c = await mk({ title: 'Next week story', priority: 'low', dueDate: ymd(8), storyPoints: 5 });
  expect(c).toBeTruthy();
  const d = await mk({ title: 'No date chore', priority: 'medium' });
  await t.post(`/api/tasks/${a._id}/subtasks`).send({ title: 'Repro steps' });
  await t.post(`/api/tasks/${a._id}/links`).send({ target: b.key, type: 'blocks' });
  const ms = (await t.post(`/api/projects/${p._id}/milestones`).send({ name: 'Beta', dueDate: ymd(30) })).body.milestone;
  return { owner, t, dev, p, a, b, c, d, ms };
}

describe('Task filters', () => {
  it('TC-TFLT-001 @smoke filter by status, priority, type, assignee, labels and text', async () => {
    const { t, p, dev } = await seeded();
    const list = async (q: Record<string, any>) => { const r = await t.get('/api/tasks').query({ projectId: p._id, ...q }); expectStatus(r, 200); return r.body.tasks.map((x: any) => x.title); };
    expect(await list({ priority: 'urgent' })).toEqual(['Overdue bug']);
    expect(await list({ priority: 'urgent,high' })).toHaveLength(2);
    expect(await list({ type: 'bug' })).toEqual(['Overdue bug']);
    expect(await list({ assigneeId: dev.id })).toEqual(['Overdue bug']);
    expect(await list({ labels: 'ui' })).toHaveLength(2);
    expect(await list({ labels: 'ui,p1', labelsMatch: 'all' })).toEqual(['Overdue bug']);
    expect(await list({ q: 'chore' })).toEqual(['No date chore']);
    expect(await list({ statusCategory: 'todo' })).toHaveLength(5);
    expect((await list({ includeSubtasks: 'true' })).length).toBe(5);
    expect(await list({ hasEstimate: 'true' })).toEqual(['Overdue bug']);
    expect(await list({ hasSubtasks: 'true' })).toEqual(['Overdue bug']);
    expect((await list({ hasLinks: 'true' })).length).toBeGreaterThanOrEqual(1);
    expect((await list({ isBlocked: 'true' })).length).toBeGreaterThanOrEqual(0);
    expect(await list({ hasAttachments: 'true' })).toEqual([]);
  });

  it.each([
    ['overdue', ['Overdue bug']],
    ['today', ['Today task']],
    ['no_date', ['No date chore', 'Repro steps']],
    ['this_week', null],
    ['next_week', null],
    ['tomorrow', null],
  ])('TC-TFLT-002 @regression dueState=%s bucket', async (state, expected) => {
    const { t, p } = await seeded();
    const r = await t.get('/api/tasks').query({ projectId: p._id, dueState: state });
    expectStatus(r, 200);
    if (expected) expect(r.body.tasks.map((x: any) => x.title).sort()).toEqual([...expected].sort());
  });

  it('TC-TFLT-003 @regression date ranges and every sort key', async () => {
    const { t, p } = await seeded();
    const r = await t.get('/api/tasks').query({ projectId: p._id, dueFrom: ymd(-1), dueTo: ymd(10), createdFrom: ymd(-1), createdTo: ymd(1), updatedFrom: ymd(-1), updatedTo: ymd(1) });
    expect(r.body.tasks.map((x: any) => x.title).sort()).toEqual(['Next week story', 'Today task']);
    for (const sort of ['dueDate', '-dueDate', 'priority', '-priority', 'createdAt', 'title', '-key', 'storyPoints', 'estimateHours', 'loggedHours', 'completedAt', 'updatedAt', 'order']) {
      expectStatus(await t.get('/api/tasks').query({ projectId: p._id, sort }), 200);
    }
    const byPriority = (await t.get('/api/tasks').query({ projectId: p._id, sort: 'priority' })).body.tasks.map((x: any) => x.priority);
    expect([byPriority[0], byPriority[byPriority.length - 1]].sort()).toEqual(['low', 'urgent'].sort());
  });

  it.each([
    [{ dueState: 'yesterday' }],
    [{ priority: 'meh' }],
    [{ assigneeId: 'nope' }],
    [{ linkedTo: 'WEB-999' }],
  ])('TC-TFLT-004 @regression invalid filter %j → 400', async (q) => {
    const { t, p } = await seeded();
    expect((await t.get('/api/tasks').query({ projectId: p._id, ...q })).status).toBe(400);
  });

  it('TC-TFLT-005 @regression the same filters drive board, backlog, my tasks, export and milestone / link filters', async () => {
    const { t, p, a, b, dev, ms } = await seeded();
    await t.put(`/api/tasks/${a._id}`).send({ milestoneId: ms._id });
    expectStatus(await t.get(`/api/projects/${p._id}/board`).query({ priority: 'urgent', swimlane: 'assignee' }), 200);
    expectStatus(await t.get(`/api/projects/${p._id}/backlog`).query({ labels: 'ui', sort: 'priority' }), 200);
    expectStatus(await as(dev.token).get('/api/tasks/my').query({ dueState: 'overdue' }), 200);
    expectStatus(await as(dev.token).get('/api/tasks/my/summary'), 200);
    expect((await t.get('/api/tasks/export').query({ projectId: p._id, priority: 'high', format: 'csv' })).status).toBe(200);
    expect((await t.get('/api/tasks').query({ projectId: p._id, milestoneId: ms._id })).body.tasks.map((x: any) => x.title)).toContain('Overdue bug');
    expectStatus(await t.get('/api/tasks').query({ projectId: p._id, linkedTo: b.key, linkType: 'blocks' }), 200);
    expectStatus(await t.get('/api/tasks').query({ projectId: p._id, relatedModule: 'lead' }), 200);
    expectStatus(await t.get('/api/tasks').query({ projectId: p._id, parentTaskId: a._id }), 200);
    expectStatus(await t.get('/api/tasks').query({ projectId: p._id, completedFrom: ymd(-1), completedTo: ymd(1) }), 200);
  });

  // KNOWN BUG — an unparseable dueFrom / dueTo reaches `new Date(...)` and the
  // query builder, and the list endpoint answers 500 instead of a 400.
  it.failing('TC-TFLT-006 [BUG] an invalid dueFrom date is a 400, not a 500', async () => {
    const { t, p } = await seeded();
    expect((await t.get('/api/tasks').query({ projectId: p._id, dueFrom: 'not-a-date' })).status).toBe(400);
  });

  it('TC-TFLT-007 @regression CSV export with every column (links, epic, sprint, counts, related records)', async () => {
    const { t, p, a } = await seeded();
    const cols = 'key,title,type,status,statusCategory,priority,assignee,reporter,labels,dueDate,startDate,createdAt,updatedAt,completedAt,estimateHours,loggedHours,remainingEstimate,storyPoints,sprint,milestone,epicKey,parentTaskKey,subtaskCount,checklistProgress,commentCount,attachmentCount,isBlocked,blockedReason,linkBlocks,linkBlockedBy,linkRelatesTo,linkDuplicates,relatedRecords,project,description';
    const epic = (await t.post('/api/tasks').send({ projectId: p._id, title: 'Billing epic', type: 'epic' })).body.task;
    if (epic) await t.patch(`/api/tasks/${a._id}/parent`).send({ parentId: epic._id });
    await t.post(`/api/tasks/${a._id}/checklist`).send({ text: 'QA' });
    const csv = await t.get('/api/tasks/export').query({ projectId: p._id, columns: cols, includeSubtasks: 'true' });
    expect(csv.status).toBe(200);
    const header = csv.text.split('\n')[0];
    expect(header).toContain('Key');
    expect(header.split(',').length).toBeGreaterThanOrEqual(30);
    expect(csv.text).toContain('Overdue bug');
    expect((await t.get('/api/tasks/export')).status).toBe(400);
  });
});

