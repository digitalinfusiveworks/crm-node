/**
 * Performance — the full appraisal workflow, asserted step by step:
 * goals (create → submit → approve → progress → verify), feedback, check-ins,
 * self & manager assessments, calculate → calibrate → approve → publish,
 * acknowledge, appeal → resolve, development actions, correction, and the
 * guard rails (own-appraisal, phase, revision, metric and weight checks).
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import TeamMember from '../../src/models/TeamMember';

const future = (days: number) => new Date(Date.now() + days * 864e5).toISOString();
const PERF = { performance: { read: true, write: false, update: true, delete: false } };

async function cycleWithEmployee(config: Record<string, any> = {}) {
  const owner = await createOwner();
  const t = as(owner.token);
  const emp = await createMember(owner, { name: 'Esha Employee', reportingManager: owner.id, reportingManagerModel: 'User', permissions: PERF });
  await TeamMember.updateOne({ _id: emp.id }, { isEmployee: true, employeeSince: new Date('2025-01-01'), joiningDate: new Date('2025-01-01') });
  const c = await t.post('/api/performance/cycles').send({
    name: 'H2 2026', start: future(-1), goalDeadline: future(1), selfDeadline: future(2), peerDeadline: future(2), managerDeadline: future(3), ackDeadline: future(4), end: future(5),
    config: { goalWeight: 60, competencyWeight: 40, peerWeight: 0, requiredSelf: true, requiredCalibration: true, competencies: ['Ownership'], approverId: owner.id, approverType: 'User', policyConfirmed: true, ...config },
  });
  expectStatus(c, 201);
  const cid = c.body._id;
  expectStatus(await t.post(`/api/performance/cycles/${cid}/publish`).send({ revision: c.body.__v, employeeIds: [emp.id] }), 200);
  const pid = (await t.get('/api/performance/participants').query({ cycleId: cid })).body.items[0]._id;
  const e = as(emp.token);
  const P = async () => (await t.get(`/api/performance/participants/${pid}`)).body;
  const act = async (who: any, action: string, body: any = {}, released = false) =>
    who.post(`/api/performance/participants/${pid}/${released ? 'released' : 'actions'}/${action}`).send({ revision: (await P()).__v, ...body });
  const ok = async (who: any, action: string, body: any = {}, released = false) => { const r = await act(who, action, body, released); expectStatus(r, 200); return r.body; };
  const phase = async (status: string) => {
    const cc = (await t.get(`/api/performance/cycles/${cid}`)).body;
    const r = await t.post(`/api/performance/cycles/${cid}/phase`).send({ revision: cc.__v, status });
    expectStatus(r, 200);
    return r.body;
  };
  return { owner, emp, t, e, cid, pid, P, act, ok, phase };
}

const goal = (o: Record<string, any> = {}) => ({ title: 'Ship billing UI', description: 'Pricing v3 screens live', metric: 'HIGHER', baseline: 0, target: 100, weight: 100, due: future(4), ...o });
const answers = { achievements: 'Shipped billing', development: 'Testing depth' };

/** Drive a participant all the way to a published appraisal. */
async function toPublished(ctx: Awaited<ReturnType<typeof cycleWithEmployee>>) {
  const { t, e, P, ok, phase } = ctx;
  await ok(e, 'goal', goal());
  const gid = (await P()).goals[0]._id;
  await ok(e, 'submit-goals');
  await ok(t, 'approve-goals');
  await phase('IN_PROGRESS');
  await ok(e, 'progress', { goalId: gid, mode: 'TOTAL', current: 100, note: 'All screens live' });
  await ok(t, 'verify-goal', { goalId: gid, reason: 'Checked in prod' });
  await phase('SELF_ASSESSMENT');
  await ok(e, 'assessment-submit', { kind: 'self', answers, summary: 'Good half', goalRatings: { [gid]: 4 }, competencyRatings: { Ownership: 4 } });
  await phase('MANAGER_REVIEW');
  await ok(t, 'assessment-submit', { kind: 'manager', answers, summary: 'Strong delivery', goalRatings: { [gid]: 4 }, goalRatingReasons: { [gid]: 'On time' }, competencyRatings: { Ownership: 4 } });
  await phase('CALIBRATION');
  await ok(t, 'calculate');
  await ok(t, 'calibrate', { rating: 4, reason: 'Consistent with peers' });
  await phase('FINALIZATION');
  await ok(t, 'approve');
  const pub = await ok(t, 'publish', { summary: 'Strong half — rating 4' });
  return { gid, pub };
}

describe('Performance — appraisal workflow', () => {
  it('TC-PERFR-001 @smoke goals → progress → verify → self & manager review → calculate → calibrate → approve → publish', async () => {
    const ctx = await cycleWithEmployee();
    await toPublished(ctx);
    const p = await ctx.P();
    expect(p.appraisal.publications).toHaveLength(1);
    expect(p.appraisal.calculation).toBeTruthy();
    expect(p.goals[0]).toMatchObject({ status: 'COMPLETED', agreement: 'APPROVED', verified: true });
    const mine = await ctx.e.get(`/api/performance/participants/${ctx.pid}`);
    expectStatus(mine, 200);
    const pdf = await ctx.t.get(`/api/performance/participants/${ctx.pid}/pdf`);
    expect(pdf.status).toBe(200);
    const rep = await ctx.t.get('/api/performance/reports').query({ cycleId: ctx.cid });
    expect(rep.body.published).toBe(1);
  });

  it('TC-PERFR-002 @regression employee acknowledges, appeals; owner resolves with the sole-administrator exception', async () => {
    const ctx = await cycleWithEmployee();
    await toPublished(ctx);
    const version = (await ctx.P()).appraisal.publications[0].version;
    expect((await ctx.act(ctx.e, 'acknowledge', { version: version + 5 }, true)).status).toBe(409);
    expect((await ctx.act(ctx.t, 'acknowledge', { version }, true)).status).toBe(403);
    await ctx.ok(ctx.e, 'acknowledge', { version, comment: 'Thanks' }, true);
    expect((await ctx.act(ctx.e, 'acknowledge', { version }, true)).status).toBe(409);
    await ctx.ok(ctx.e, 'appeal', { reason: 'Ownership deserves a 5' }, true);
    expect((await ctx.act(ctx.e, 'appeal', { reason: 'Again' }, true)).status).toBe(409);
    const appeal0 = (await ctx.P()).appraisal.appeals[0];
    const appealId = appeal0.id ?? appeal0._id;
    expect((await ctx.act(ctx.t, 'resolve-appeal', { appealId, reason: 'Upheld' }, true)).status).toBe(403); // owner is also the manager: needs the sole-administrator exception
    await ctx.ok(ctx.t, 'resolve-appeal', { appealId, reason: 'Rating upheld after review', soleAdministrator: true, confirmNoReviewer: true, exceptionReason: 'Two-person company' }, true);
    expect((await ctx.P()).appraisal.appeals[0].status).not.toBe('OPEN');
  });

  it('TC-PERFR-003 @regression a correction can be opened once; administrative close waits for it', async () => {
    const ctx = await cycleWithEmployee();
    await toPublished(ctx);
    await ctx.ok(ctx.t, 'correction', { reason: 'Typo in summary' }, true);
    expect((await ctx.act(ctx.t, 'correction', { reason: 'Again' }, true)).status).toBe(409);
    expect((await ctx.act(ctx.t, 'close-exception', { reason: 'Left company' }, true)).status).toBe(409);
    expect((await ctx.act(ctx.e, 'correction', { reason: 'Mine' }, true)).status).toBe(403);
    expect((await ctx.act(ctx.t, 'teleport', {}, true)).status).toBe(400);
  });

  it('TC-PERFR-004 @regression development actions and their progress', async () => {
    const ctx = await cycleWithEmployee();
    expect((await ctx.act(ctx.e, 'development', { objective: 'x' })).status).toBe(403);
    await ctx.ok(ctx.t, 'development', { objective: 'Lead a design review', competency: 'Ownership', mentor: 'Owner', due: future(4) });
    const dev = (await ctx.P()).development[0];
    await ctx.ok(ctx.t, 'development', { developmentId: dev._id, objective: 'Lead two design reviews', competency: 'Ownership', due: future(4), status: 'IN_PROGRESS' });
    expect((await ctx.act(ctx.t, 'development', { developmentId: dev._id, objective: 'Done', due: future(4), status: 'COMPLETED' })).status).toBe(400);
    await ctx.ok(ctx.t, 'development', { developmentId: dev._id, objective: 'Done', due: future(4), status: 'COMPLETED', evidence: 'Review notes' });
  });

  it('TC-PERFR-005 @regression feedback visibility and check-ins', async () => {
    const ctx = await cycleWithEmployee();
    expect((await ctx.act(ctx.e, 'feedback', { visibility: 'PUBLIC', text: 'x' })).status).toBe(400);
    await ctx.ok(ctx.e, 'feedback', { visibility: 'EMPLOYEE_SHARED', type: 'PRAISE', text: 'Great teamwork' });
    await ctx.ok(ctx.t, 'feedback', { visibility: 'AUTHOR_PRIVATE', text: 'Note to self' });
    await ctx.ok(ctx.t, 'feedback', { visibility: 'HR_RESTRICTED', text: 'Sensitive' });
    expect((await ctx.act(ctx.e, 'checkin', { date: future(1).slice(0, 10), agenda: 'x' })).status).toBe(403);
    expect((await ctx.act(ctx.t, 'checkin', { date: 'soon', agenda: 'Progress' })).status).toBe(400);
    await ctx.ok(ctx.t, 'checkin', { date: future(1).slice(0, 10), agenda: 'Progress', sharedSummary: 'On track', privateNotes: 'none', actions: [{ title: 'Finish QA', due: future(2).slice(0, 10) }] });
    const ci = (await ctx.P()).checkins[0];
    await ctx.ok(ctx.t, 'checkin', { checkinId: ci._id, date: future(1).slice(0, 16), agenda: 'Progress (moved)', status: 'COMPLETED' });
    expect((await ctx.act(ctx.t, 'checkin', { checkinId: '65f0a0a0a0a0a0a0a0a0a0a0', date: future(1).slice(0, 10), agenda: 'x' })).status).toBe(404);
  });

  it.each([
    ['unsupported metric', { metric: 'VIBES' }],
    ['due date outside the cycle', { due: future(30) }],
    ['missing due date', { due: undefined }],
    ['weight above 100', { weight: 150 }],
    ['empty title', { title: '' }],
  ])('TC-PERFR-006 @regression a goal with %s is rejected', async (_l, patch) => {
    const ctx = await cycleWithEmployee();
    const r = await ctx.act(ctx.e, 'goal', goal(patch));
    expect(r.status).toBe(400);
  });

  it('TC-PERFR-007 @regression goal weights, milestones, metric changes and cancellation', async () => {
    const ctx = await cycleWithEmployee();
    await ctx.ok(ctx.e, 'goal', goal({ weight: 70 }));
    expect((await ctx.act(ctx.e, 'goal', goal({ title: 'Second', weight: 40 }))).status).toBe(400);
    await ctx.ok(ctx.e, 'goal', goal({ title: 'Docs', weight: 30, metric: 'MILESTONE', milestones: [{ title: 'Draft', weight: 50 }, { title: 'Publish', weight: 50 }] }));
    expect((await ctx.act(ctx.e, 'goal', goal({ title: 'Dup', weight: 1, metric: 'MILESTONE', milestones: [{ title: 'A', weight: 50 }, { title: 'a', weight: 50 }] }))).status).toBe(400);
    let p = await ctx.P();
    const [g1, g2] = p.goals;
    expect((await ctx.act(ctx.e, 'goal', { ...goal({ weight: 70, metric: 'BINARY' }), goalId: g1._id, reason: 'Simplify' })).status).toBe(400);
    await ctx.ok(ctx.e, 'goal', { ...goal({ weight: 70, metric: 'BINARY', target: 1 }), goalId: g1._id, reason: 'Simplify', resetProgress: true });
    await ctx.ok(ctx.e, 'goal', { ...goal({ title: 'Docs', weight: 30, metric: 'MILESTONE', milestones: [{ title: 'Draft', weight: 40 }, { title: 'Publish', weight: 60 }] }), goalId: g2._id, reason: 'Rebalance' });
    expect((await ctx.act(ctx.e, 'goal', { ...goal(), goalId: '65f0a0a0a0a0a0a0a0a0a0a0', reason: 'x' })).status).toBe(404);
    expect((await ctx.act(ctx.t, 'approve-goals')).status).toBe(409);
    await ctx.ok(ctx.e, 'submit-goals');
    expect((await ctx.act(ctx.e, 'approve-goals')).status).toBe(403);
    await ctx.ok(ctx.t, 'return-goals', { reason: 'Add a metric' });
    await ctx.ok(ctx.e, 'submit-goals');
    await ctx.ok(ctx.t, 'approve-goals');
    p = await ctx.P();
    const ms = p.goals[1].milestones;
    await ctx.ok(ctx.e, 'progress', { goalId: p.goals[1]._id, completedMilestones: [ms[0]._id], current: 0, note: 'Draft done' });
    expect((await ctx.act(ctx.e, 'progress', { goalId: p.goals[1]._id, completedMilestones: ['65f0a0a0a0a0a0a0a0a0a0a0'], current: 0, note: 'x' })).status).toBe(400);
    expect((await ctx.act(ctx.e, 'progress', { goalId: p.goals[0]._id, current: 5, note: 'x' })).status).toBe(400);
    expect((await ctx.act(ctx.e, 'progress', { goalId: p.goals[0]._id, mode: 'ADD', current: 1, note: 'x' })).status).toBe(400);
    expect((await ctx.act(ctx.e, 'progress', { goalId: p.goals[0]._id, mode: 'SOMETIMES', current: 1, note: 'x' })).status).toBe(400);
    await ctx.ok(ctx.e, 'progress', { goalId: p.goals[0]._id, current: 1, note: 'Done', status: 'COMPLETED' });
    expect((await ctx.act(ctx.t, 'verify-goal', { goalId: '65f0a0a0a0a0a0a0a0a0a0a0' })).status).toBe(404);
    await ctx.ok(ctx.t, 'cancel-goal', { goalId: p.goals[1]._id, reason: 'Descoped' });
    expect((await ctx.act(ctx.e, 'progress', { goalId: p.goals[1]._id, current: 1, note: 'x' })).status).toBe(409);
  });

  it('TC-PERFR-008 @regression assessment rules: required answers, who may write, locks and returns', async () => {
    const ctx = await cycleWithEmployee();
    await ctx.ok(ctx.e, 'goal', goal());
    const gid = (await ctx.P()).goals[0]._id;
    await ctx.ok(ctx.e, 'submit-goals');
    await ctx.ok(ctx.t, 'approve-goals');
    expect((await ctx.act(ctx.e, 'assessment-submit', { kind: 'self', answers })).status).toBe(409);
    await ctx.phase('IN_PROGRESS');
    await ctx.phase('SELF_ASSESSMENT');
    expect((await ctx.act(ctx.t, 'assessment-save', { kind: 'self', answers })).status).toBe(403);
    expect((await ctx.act(ctx.e, 'assessment-save', { kind: 'peer', answers })).status).toBe(400);
    expect((await ctx.act(ctx.e, 'assessment-submit', { kind: 'self', answers: { achievements: 'only one' } })).status).toBe(400);
    await ctx.ok(ctx.e, 'assessment-save', { kind: 'self', answers: { achievements: 'Draft' } });
    await ctx.ok(ctx.e, 'assessment-submit', { kind: 'self', answers, summary: 'Good half', goalRatings: { [gid]: 4 }, competencyRatings: { Ownership: 4 } });
    expect((await ctx.act(ctx.e, 'assessment-save', { kind: 'self', answers })).status).toBe(409);
    await ctx.ok(ctx.t, 'return-assessment', { kind: 'self', reason: 'Add detail' });
    await ctx.ok(ctx.e, 'assessment-submit', { kind: 'self', answers, summary: 'More detail', goalRatings: { [gid]: 4 }, competencyRatings: { Ownership: 4 } });
    await ctx.phase('MANAGER_REVIEW');
    expect((await ctx.act(ctx.e, 'assessment-save', { kind: 'manager', answers })).status).toBe(403);
    expect((await ctx.act(ctx.t, 'assessment-submit', { kind: 'manager', answers, summary: 'x', goalRatings: { [gid]: 4 } })).status).toBe(400);
    expect((await ctx.act(ctx.t, 'assessment-submit', { kind: 'manager', answers, summary: 'x', goalRatings: { [gid]: 4 }, competencyRatings: { Ownership: 4 } })).status).toBe(400); // goal not verified yet
    expect((await ctx.act(ctx.t, 'calculate')).status).toBe(409);
    expect((await ctx.act(ctx.e, 'calculate')).status).toBe(403);
  });

  it('TC-PERFR-009 @regression HR actions: reassign manager, waive self review, exclude; phases only move forward', async () => {
    const ctx = await cycleWithEmployee();
    const mgr = await createMember(ctx.owner, { name: 'Mo Manager', permissions: PERF });
    expect((await ctx.act(ctx.e, 'reassign', { managerId: mgr.id, managerType: 'TeamMember', reason: 'x' })).status).toBe(403);
    expect((await ctx.act(ctx.t, 'reassign', { managerId: ctx.emp.id, managerType: 'TeamMember', reason: 'x' })).status).toBe(400);
    await ctx.ok(ctx.t, 'reassign', { managerId: mgr.id, managerType: 'TeamMember', reason: 'Team change' });
    expect(String((await ctx.P()).managerId)).toBe(mgr.id);
    await ctx.ok(ctx.t, 'waive-self', { reason: 'Long leave' });
    const cc = (await ctx.t.get(`/api/performance/cycles/${ctx.cid}`)).body;
    expect((await ctx.t.post(`/api/performance/cycles/${ctx.cid}/phase`).send({ revision: cc.__v, status: 'FINALIZATION' })).status).toBe(409);
    expect((await ctx.t.post(`/api/performance/cycles/${ctx.cid}/phase`).send({ revision: cc.__v + 9, status: 'IN_PROGRESS' })).status).toBe(409);
    expect((await ctx.act(ctx.t, 'nonsense')).status).toBe(400);
    expect((await ctx.t.post(`/api/performance/participants/${ctx.pid}/actions/goal`).send({ revision: 999, ...goal() })).status).toBe(409);
    await ctx.ok(ctx.t, 'exclude', { reason: 'Contract ended' });
    expect((await ctx.act(ctx.e, 'goal', goal())).status).toBe(409);
  });

  it('TC-PERFR-010 @regression cycle reopen / extend / complete / cancel guards', async () => {
    const ctx = await cycleWithEmployee();
    const cyc = async () => (await ctx.t.get(`/api/performance/cycles/${ctx.cid}`)).body;
    const post = async (action: string, body: any = {}) => ctx.t.post(`/api/performance/cycles/${ctx.cid}/${action}`).send({ revision: (await cyc()).__v, ...body });
    expect((await post('extend', { field: 'end', value: future(-3), reason: 'x' })).status).toBe(400);
    expect((await post('extend', { field: 'bogus', value: future(9), reason: 'x' })).status).toBe(400);
    expectStatus(await post('extend', { field: 'end', value: future(9), reason: 'More time' }), 200);
    expect((await post('complete')).status).toBe(409);
    expect((await post('publish', { employeeIds: [ctx.emp.id] })).status).toBe(409);
    await ctx.phase('IN_PROGRESS');
    await ctx.phase('SELF_ASSESSMENT');
    expectStatus(await post('reopen-self', { reason: 'Late joiner', participantIds: [ctx.pid] }), 200);
    expect((await post('warp')).status).toBe(400);
    expectStatus(await post('cancel', { reason: 'Re-planning' }), 200);
    expect((await post('cancel', { reason: 'again' })).status).toBe(409);
  });
});
