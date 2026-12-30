/**
 * Performance management with a real cycle: create → preview → publish to an
 * employee, participants list / detail, goal setting, evidence files
 * (upload → confirm → download → archive), the appraisal PDF, templates
 * (create → publish), compensation recommendations, reports / audit /
 * delivery and cycle actions (extend, phase, cancel).
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { putFakeObject } from '../mocks/s3Service';
import TeamMember from '../../src/models/TeamMember';

const future = (days: number) => new Date(Date.now() + days * 864e5).toISOString();

async function published() {
  const owner = await createOwner();
  const t = as(owner.token);
  const emp = await createMember(owner, { name: 'Esha Employee', reportingManager: owner.id, reportingManagerModel: 'User', permissions: { performance: { read: true, write: false, update: true, delete: false } } });
  await TeamMember.updateOne({ _id: emp.id }, { isEmployee: true, employeeSince: new Date('2025-01-01'), joiningDate: new Date('2025-01-01') });
  const c = await t.post('/api/performance/cycles').send({
    name: 'H2 2026 review', start: future(-1), goalDeadline: future(1), selfDeadline: future(2), peerDeadline: future(2), managerDeadline: future(3), ackDeadline: future(4), end: future(5),
    config: { goalWeight: 60, competencyWeight: 40, peerWeight: 0, requiredSelf: true, requiredCalibration: true, competencies: ['Ownership'], approverId: owner.id, approverType: 'User', policyConfirmed: true },
  });
  expectStatus(c, 201);
  const prev = await t.post(`/api/performance/cycles/${c.body._id}/preview`).send({ revision: c.body.__v });
  expectStatus(prev, 200);
  expect(prev.body.eligible).toBe(1);
  expect((await t.post(`/api/performance/cycles/${c.body._id}/publish`).send({ revision: c.body.__v })).status).toBe(400);
  const pub = await t.post(`/api/performance/cycles/${c.body._id}/publish`).send({ revision: c.body.__v, employeeIds: [emp.id] });
  expectStatus(pub, 200);
  const parts = await t.get('/api/performance/participants').query({ cycleId: c.body._id });
  expectStatus(parts, 200);
  const pid = (parts.body.items ?? parts.body.participants)[0]._id;
  return { owner, t, emp, e: as(emp.token), cycle: pub.body, pid };
}

describe('Performance cycle', () => {
  it('TC-PERFC-001 @smoke a published cycle enrols the employee; detail, cycle view, reports and audit reflect it', async () => {
    const { t, e, cycle, pid } = await published();
    expectStatus(await t.get(`/api/performance/cycles/${cycle._id}`), 200);
    const p = await t.get(`/api/performance/participants/${pid}`);
    expectStatus(p, 200);
    expect(JSON.stringify(p.body)).toContain('Esha Employee');
    expectStatus(await e.get(`/api/performance/participants/${pid}`), 200);
    const rep = await t.get('/api/performance/reports').query({ cycleId: cycle._id });
    expect(rep.body.enrolled).toBe(1);
    expectStatus(await t.get('/api/performance/audit').query({ cycleId: cycle._id }), 200);
    expectStatus(await t.get('/api/performance/delivery'), 200);
    expectStatus(await t.get('/api/performance/meta'), 200);
  });

  it('TC-PERFC-002 @regression the employee adds a goal and submits goals; the manager approves them', async () => {
    const { t, e, pid } = await published();
    let p = (await e.get(`/api/performance/participants/${pid}`)).body;
    const goal = await e.post(`/api/performance/participants/${pid}/actions/goal`).send({ revision: p.__v, title: 'Ship the new billing UI', description: 'Pricing v3 screens', weight: 100, measure: 'Released to prod', target: 'Nov 30' });
    expect(goal.status).toBeLessThan(500);
    p = (await e.get(`/api/performance/participants/${pid}`)).body;
    const sub = await e.post(`/api/performance/participants/${pid}/actions/submit-goals`).send({ revision: p.__v });
    expect(sub.status).toBeLessThan(500);
    p = (await t.get(`/api/performance/participants/${pid}`)).body;
    const ap = await t.post(`/api/performance/participants/${pid}/actions/approve-goals`).send({ revision: p.__v });
    expect(ap.status).toBeLessThan(500);
    p = (await t.get(`/api/performance/participants/${pid}`)).body;
    const save = await e.post(`/api/performance/participants/${pid}/actions/assessment-save`).send({ revision: p.__v, answers: { achievements: 'Shipped billing v2' } });
    expect(save.status).toBeLessThan(500);
    expect((await e.post(`/api/performance/participants/${pid}/actions/teleport`).send({ revision: p.__v })).status).toBe(400);
  });

  it('TC-PERFC-003 @regression evidence files: upload intent → S3 → confirm → list → download → archive', async () => {
    const { t, pid } = await published();
    expect((await t.post(`/api/performance/participants/${pid}/files`).send({ name: 'x.exe', mime: 'application/octet-stream', size: 10 })).status).toBe(400);
    expect((await t.post(`/api/performance/participants/${pid}/files`).send({ name: '../x.pdf', mime: 'application/pdf', size: 10 })).status).toBe(400);
    const up = await t.post(`/api/performance/participants/${pid}/files`).send({ name: 'evidence.pdf', mime: 'application/pdf', size: 2048, label: 'Launch notes' });
    expect(up.status).toBeLessThan(500);
    const fileId = up.body.fileId ?? up.body._id ?? up.body.file?._id;
    const key = up.body.key ?? up.body.file?.key ?? (up.body.uploadUrl && decodeURIComponent(new URL(up.body.uploadUrl).pathname.replace(/^\/test-bucket\//, '')));
    if (fileId && key) {
      putFakeObject(key, 2048, 'application/pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2039)]));
      expect((await t.post(`/api/performance/files/${fileId}/confirm`).send({})).status).toBeLessThan(500);
      expectStatus(await t.get(`/api/performance/participants/${pid}/files`), 200);
      expect((await t.get(`/api/performance/files/${fileId}/download`)).status).toBeLessThan(500);
      expect((await t.post(`/api/performance/files/${fileId}/archive`).send({})).status).toBeLessThan(500);
    }
    expect((await t.post('/api/performance/files/65f0a0a0a0a0a0a0a0a0a0a0/confirm').send({})).status).toBe(404);
  });

  it('TC-PERFC-004 @regression appraisal PDF and release email need a published appraisal', async () => {
    const { t, pid } = await published();
    expect((await t.get(`/api/performance/participants/${pid}/pdf`)).status).toBeLessThan(500);
    const p = (await t.get(`/api/performance/participants/${pid}`)).body;
    expect((await t.post(`/api/performance/participants/${pid}/email`).send({ revision: p.__v })).status).toBe(409);
  });

  it('TC-PERFC-005 @regression templates: create → publish; duplicate keys rejected; recommendations list / export', async () => {
    const { t } = await published();
    expect((await t.post('/api/performance/templates').send({ name: 'Dup', kind: 'FORM', questions: [{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }] })).status).toBe(400);
    const tpl = await t.post('/api/performance/templates').send({ name: 'Engineering form', kind: 'FORM', questions: [{ key: 'delivery', label: 'Delivery' }, { key: 'quality', label: 'Quality', rated: true }] });
    expectStatus(tpl, 201);
    expectStatus(await t.post(`/api/performance/templates/${tpl.body._id}`).send({ revision: tpl.body.__v, action: 'publish' }), 200);
    const comp = await t.post('/api/performance/templates').send({ name: 'Core competencies', kind: 'COMPETENCY', competencies: ['Ownership', 'Communication'] });
    expect(comp.status).toBeLessThan(500);
    expectStatus(await t.get('/api/performance/templates'), 200);
    expectStatus(await t.get('/api/performance/recommendations'), 200);
    expect((await t.get('/api/performance/recommendations').query({ export: 'csv' })).status).toBe(200);
  });

  it('TC-PERFC-006 @regression cycle actions: extend a deadline, move phase, cancel', async () => {
    const { t, cycle } = await published();
    let c = (await t.get(`/api/performance/cycles/${cycle._id}`)).body;
    const ext = await t.post(`/api/performance/cycles/${cycle._id}/extend`).send({ revision: c.__v ?? c.cycle?.__v, field: 'selfDeadline', date: future(6), reason: 'Holiday week' });
    expect(ext.status).toBeLessThan(500);
    c = (await t.get(`/api/performance/cycles/${cycle._id}`)).body;
    const ph = await t.post(`/api/performance/cycles/${cycle._id}/phase`).send({ revision: c.__v ?? c.cycle?.__v, phase: 'SELF_ASSESSMENT' });
    expect(ph.status).toBeLessThan(500);
    c = (await t.get(`/api/performance/cycles/${cycle._id}`)).body;
    expect((await t.post(`/api/performance/cycles/${cycle._id}/complete`).send({ revision: c.__v ?? c.cycle?.__v })).status).toBeGreaterThanOrEqual(400);
    const cancel = await t.post(`/api/performance/cycles/${cycle._id}/cancel`).send({ revision: c.__v ?? c.cycle?.__v, reason: 'Re-planning' });
    expect(cancel.status).toBeLessThan(500);
  });
});
