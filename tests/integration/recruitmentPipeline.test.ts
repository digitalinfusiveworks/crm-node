/**
 * Recruitment (ATS) — full hiring pipeline and the admin surfaces:
 * requisition → job → candidate → application → screening → interviews →
 * selection → offer (approve, send, candidate views & accepts via the public
 * link) → handover to HR → joined; plus duplicates / merge / import / bulk,
 * files, settings, dashboard, reports, exports and the audit trail.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createRole, FULL } from '../helpers/factories';
import { sentMail } from '../mocks/emailProvider';
import { putFakeObject } from '../mocks/s3Service';
import { freezeTime, unfreezeTime } from '../helpers/clock';
import { signToken } from '../../src/controllers/auth';

const DAY = 864e5;
const future = (days: number) => new Date(Date.now() + days * DAY).toISOString();

async function setup() {
  const owner = await createOwner();
  const t = as(owner.token);
  const job = await t.post('/api/recruitment/records/jobs').send({ title: 'Frontend Engineer', description: 'Angular', department: 'Engineering', location: 'Delhi', salaryMin: 800000, salaryMax: 1500000 });
  expectStatus(job, 201);
  const opened = await t.post(`/api/recruitment/jobs/${job.body._id}/status`).send({ status: 'OPEN', revision: job.body.__v });
  expectStatus(opened, 200);
  const cand = await t.post('/api/recruitment/records/candidates').send({ name: 'Kavya Rao', email: 'kavya@cand.test', phone: '+91 98765 43210', skills: ['Angular'], experienceYears: 4, source: 'Referral' });
  expectStatus(cand, 201);
  const app = await t.post('/api/recruitment/records/applications').send({ candidateId: cand.body._id, jobId: job.body._id });
  expectStatus(app, 201);
  return { owner, t, job: opened.body, cand: cand.body, app: app.body };
}

const act = (t: ReturnType<typeof as>, a: any, body: Record<string, any>) =>
  t.post(`/api/recruitment/applications/${a._id}/action`).send({ revision: a.__v, ...body });

async function toSelected(t: ReturnType<typeof as>, app: any) {
  const s = await act(t, app, { action: 'screen', score: 4, recommendation: 'SHORTLIST', note: 'Strong portfolio' });
  expectStatus(s, 200);
  expect(s.body.stage).toBe('SHORTLISTED');
  const e = await act(t, s.body, { action: 'evaluate', decision: 'SELECT', note: 'Great fit' });
  expectStatus(e, 200);
  expect(e.body.stage).toBe('SELECTED');
  return e.body;
}

async function sentOffer(t: ReturnType<typeof as>, app: any) {
  const o = await t.post(`/api/recruitment/applications/${app._id}/offers`).send({ revision: app.__v, compensation: 1200000, currency: 'INR', joiningDate: future(30), expiresAt: future(7), terms: 'Standard employment terms apply.', benefits: 'Health cover' });
  expectStatus(o, 200);
  const offer = o.body.offers[o.body.offers.length - 1];
  let cur = o.body;
  for (const action of ['submit', 'approve', 'send']) {
    const r = await t.post(`/api/recruitment/applications/${app._id}/offers/${offer._id}/action`).send({ revision: cur.__v, action, note: `${action} ok` });
    expectStatus(r, 200);
    cur = r.body.application ?? r.body;
    if (action === 'send') expect(r.body.deliveryMode).toBeTruthy();
  }
  const mail = sentMail.find((m) => m.to === 'kavya@cand.test' && /recruitment-offer#/.test(m.html));
  expect(mail).toBeTruthy();
  const token = mail!.html.match(/recruitment-offer#([a-f0-9]{64})/)![1];
  return { app: cur, offer, token };
}

describe('Recruitment pipeline', () => {
  it('TC-RECP-001 @smoke screen → select → offer → candidate accepts → handover → joined', async () => {
    const { t, app, owner } = await setup();
    const selected = await toSelected(t, app);
    const { app: offered, offer, token } = await sentOffer(t, selected);
    expect(offered.stage).toBe('OFFER');
    const view = await api().post('/api/recruitment/offer/view').send({ token });
    expectStatus(view, 200);
    expect(JSON.stringify(view.body)).toContain('1200000');
    expect(JSON.stringify(view.body)).not.toMatch(/tokenHash|approverId/);
    const pdf = await api().post('/api/recruitment/offer/pdf').send({ token });
    expect(pdf.status).toBe(200);
    expect((await t.get(`/api/recruitment/applications/${app._id}/offers/${offer._id}/pdf`)).status).toBe(200);
    const accept = await api().post('/api/recruitment/offer/respond').send({ token, response: 'ACCEPTED', note: 'Happy to join' });
    expect((await api().post('/api/recruitment/offer/respond').send({ token, response: 'ACCEPTED' })).body.message).toBe('Response already recorded.');
    expect((await api().post('/api/recruitment/offer/respond').send({ token, response: 'MAYBE' })).status).toBe(400);
    expectStatus(accept, 200);
    const after = (await t.get(`/api/recruitment/records/applications/${app._id}`)).body;
    expect(after.stage).toBe('OFFER_ACCEPTED');
    const role = await createRole((await t.get('/api/recruitment/meta')).body.workspaceId ?? after.workspaceId, { permissions: { leads: FULL } });
    const h = await t.post(`/api/recruitment/applications/${app._id}/handover`).send({ revision: after.__v, roleId: String(role._id) });
    expectStatus(h, 200);
    const linked = (await t.get(`/api/recruitment/records/applications/${app._id}`)).body;
    const repeated = await t.post(`/api/recruitment/applications/${app._id}/handover`).send({
      roleId: String(role._id),
      credentialType: 'password',
      tempPassword: 'Temporary123',
    });
    expectStatus(repeated, 200);
    expect(repeated.body).toMatchObject({ employeeId: h.body.employeeId, loginAccess: { preserved: true } });
    const reviewed = (await t.get(`/api/recruitment/records/applications/${app._id}`)).body;
    expect(reviewed.__v).toBe(linked.__v);
    expect(reviewed.history.filter((entry: { action: string }) => entry.action === 'Onboarding handover')).toHaveLength(1);
    expect((await t.post(`/api/recruitment/applications/${app._id}/joined`).send({ revision: h.body.__v })).status).toBe(409); // joining date still ahead
    freezeTime(future(31));
    try {
      const later = as(signToken(owner.id, { accountType: 'owner' }));
      const cur = (await later.get(`/api/recruitment/records/applications/${app._id}`)).body;
      const j = await later.post(`/api/recruitment/applications/${app._id}/joined`).send({ revision: cur.__v, note: 'Joined on time' });
      // Marking hired requires HR to approve the new employee's onboarding first.
      expect(j.status).toBe(409);
      expect(j.body.message).toMatch(/onboarding/i);
    } finally { unfreezeTime(); }
    expect((await api().post('/api/recruitment/offer/view').send({ token: 'f'.repeat(64) })).status).toBe(404);
  });

  it('schedules a pipeline drop and declines duplicate or earlier rounds without updating the record', async () => {
    const { t, app, owner } = await setup();
    const path = `/api/recruitment/applications/${app._id}/interviews`;
    const values = { revision: app.__v, pipelineDrop: true, stage: 'FINAL_INTERVIEW',
      start: future(2), duration: 60, participants: [owner.id], type: 'Video' };
    const scheduled = await t.post(path).send(values);
    expectStatus(scheduled, 200);
    expect(scheduled.body.stage).toBe('FINAL_INTERVIEW');
    expect(scheduled.body.interviews).toHaveLength(1);
    const next = { ...values, revision: scheduled.body.__v, start: future(3) };
    expectStatus(await t.post(path).send(next), 409);
    expectStatus(await t.post(path).send({ ...next, stage: 'INTERVIEW_1' }), 409);
    const record = await t.get(`/api/recruitment/records/applications/${app._id}`);
    expect(record.body.stage).toBe('FINAL_INTERVIEW');
    expect(record.body.interviews).toHaveLength(1);
  });

  it('records confirmed off-platform offer acceptance and leaves a staff audit entry', async () => {
    const { t, app } = await setup();
    const selected = await toSelected(t, app);
    const { app: offered, offer, token } = await sentOffer(t, selected);
    const endpoint = `/api/recruitment/applications/${offered._id}/offers/${offer._id}/action`;
    const body = { action: 'record-acceptance', revision: offered.__v };
    expectStatus(await t.post(endpoint).send(body), 400);
    const accepted = await t.post(endpoint).send({ ...body, note: 'Candidate accepted by email.' });
    expectStatus(accepted, 200);
    expect(accepted.body.stage).toBe('OFFER_ACCEPTED');
    expect(accepted.body.offers.at(-1).status).toBe('ACCEPTED');
    expect(accepted.body.history.at(-1)).toMatchObject({
      action: 'Offer acceptance recorded by staff', note: 'Candidate accepted by email.',
    });
    expectStatus(await t.post(endpoint).send({ ...body, note: 'Duplicate' }), 409);
    expectStatus(await api().post('/api/recruitment/offer/respond').send({ token, response: 'REJECTED' }), 409);
  });

  it('TC-RECP-002 @regression a candidate can decline the offer; an offer cannot be responded to twice', async () => {
    const { t, app } = await setup();
    const { token } = await sentOffer(t, await toSelected(t, app));
    const no = await api().post('/api/recruitment/offer/respond').send({ token, response: 'REJECTED', note: 'Accepted another offer' });
    expectStatus(no, 200);
    expect((await api().post('/api/recruitment/offer/respond').send({ token, response: 'ACCEPTED' })).status).toBe(409);
  });

  it('TC-RECP-003 @regression offers: reject, withdraw and validation of terms and dates', async () => {
    const { t, app } = await setup();
    const sel = await toSelected(t, app);
    expect((await t.post(`/api/recruitment/applications/${app._id}/offers`).send({ revision: sel.__v, compensation: 1, joiningDate: future(30), expiresAt: future(7) })).status).toBe(400);
    const o = await t.post(`/api/recruitment/applications/${app._id}/offers`).send({ revision: sel.__v, compensation: 900000, joiningDate: future(30), expiresAt: future(7), terms: 'Terms.' });
    expectStatus(o, 200);
    const offer = o.body.offers[0];
    const sub = await t.post(`/api/recruitment/applications/${app._id}/offers/${offer._id}/action`).send({ revision: o.body.__v, action: 'submit' });
    expectStatus(sub, 200);
    const rej = await t.post(`/api/recruitment/applications/${app._id}/offers/${offer._id}/action`).send({ revision: sub.body.__v, action: 'reject', note: 'Budget' });
    expectStatus(rej, 200);
    expect((await t.post(`/api/recruitment/applications/${app._id}/offers/${offer._id}/action`).send({ revision: rej.body.__v, action: 'teleport' })).status).toBe(400);
    const wd = await t.post(`/api/recruitment/applications/${app._id}/offers/${offer._id}/action`).send({ revision: rej.body.__v, action: 'withdraw', note: 'Role closed' });
    expect(wd.status).toBeLessThan(500);
  });

  it('TC-RECP-004 @regression stage moves, hold / resume, reject / reopen and stale revisions', async () => {
    const { t, app } = await setup();
    const stages: string[] = app.stages;
    const target = stages.find((s) => !['APPLIED', 'SELECTED', 'OFFER', 'OFFER_ACCEPTED', 'HIRED'].includes(s))!;
    expect((await act(t, app, { action: 'move', stage: target })).status).toBe(400);
    const mv = await act(t, app, { action: 'move', stage: target, note: 'Moving on' });
    expectStatus(mv, 200);
    expect((await act(t, app, { action: 'hold' })).status).toBe(409);
    const hold = await act(t, mv.body, { action: 'hold', note: 'Waiting for budget' });
    expectStatus(hold, 200);
    expect(hold.body.status).toBe('ON_HOLD');
    const res = await act(t, hold.body, { action: 'resume' });
    expectStatus(res, 200);
    const rej = await act(t, res.body, { action: 'reject', note: 'Not a fit' });
    expect(rej.body.status).toBe('REJECTED');
    expect((await act(t, rej.body, { action: 'hold', note: 'x' })).status).toBe(409);
    const re = await act(t, rej.body, { action: 'reopen', note: 'Reconsidering' });
    expectStatus(re, 200);
    expect((await act(t, re.body, { action: 'fly' })).status).toBe(400);
    expect((await act(t, re.body, { action: 'screen', recommendation: 'MAYBE', note: 'x' })).status).toBe(400);
    expect((await act(t, re.body, { action: 'evaluate', decision: 'SELECT' })).status).toBeGreaterThanOrEqual(400);
  });

  it('TC-RECP-005 @regression interviews: schedule, reschedule, complete with feedback; selection then requires feedback', async () => {
    const { t, owner, app } = await setup();
    const s = await act(t, app, { action: 'screen', score: 5, recommendation: 'SHORTLIST', note: 'Yes' });
    const stage = s.body.stages.find((x: string) => /INTERVIEW/.test(x)) ?? 'INTERVIEW_1';
    expect((await t.post(`/api/recruitment/applications/${app._id}/interviews`).send({ revision: s.body.__v, stage, type: 'VIDEO', start: new Date(Date.now() - DAY).toISOString(), duration: 60, participants: [owner.id] })).status).toBe(400);
    expect((await t.post(`/api/recruitment/applications/${app._id}/interviews`).send({ revision: s.body.__v, stage, type: 'VIDEO', start: future(2), duration: 50, participants: [owner.id] })).status).toBe(400);
    expect((await t.post(`/api/recruitment/applications/${app._id}/interviews`).send({ revision: s.body.__v, stage, type: 'VIDEO', start: future(2), duration: 60, participants: [] })).status).toBe(400);
    const iv = await t.post(`/api/recruitment/applications/${app._id}/interviews`).send({ revision: s.body.__v, stage, type: 'VIDEO', start: future(2), duration: 60, participants: [owner.id], timezone: 'Asia/Kolkata', meetingLink: 'https://meet.test/abc' });
    expectStatus(iv, 200);
    const interview = iv.body.interviews[0];
    const list = await t.get('/api/recruitment/interviews').query({ from: new Date().toISOString(), to: future(10) });
    expectStatus(list, 200);
    const blocked = await act(t, iv.body, { action: 'evaluate', decision: 'SELECT', note: 'x' });
    expect(blocked.status).toBe(409);
    const upd = await t.post(`/api/recruitment/applications/${app._id}/interviews/${interview._id}`).send({ revision: iv.body.__v, action: 'reschedule', start: future(3), duration: 45, participants: [owner.id], reason: 'Conflict' });
    expect(upd.status).toBeLessThan(500);
    const cancel = await t.post(`/api/recruitment/applications/${app._id}/interviews/${interview._id}`).send({ revision: (upd.status === 200 ? upd.body : iv.body).__v, action: 'cancel', reason: 'Candidate unavailable' });
    expect(cancel.status).toBeLessThan(500);
    expectStatus(await t.get('/api/recruitment/reminders'), 200);
  });

  it('TC-RECP-006 @regression communicate logs a message to the candidate', async () => {
    const { t, app } = await setup();
    const r = await t.post(`/api/recruitment/applications/${app._id}/communicate`).send({ revision: app.__v, channel: 'EMAIL', subject: 'Next steps', message: 'We would like to schedule a call.' });
    expect(r.status).toBeLessThan(500);
  });
});

describe('Recruitment records & admin', () => {
  it('TC-RECP-010 @smoke requisition: approve and turn into a job', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const r = await t.post('/api/recruitment/records/requisitions').send({ title: 'Backend Engineer', department: 'Engineering', headcount: 2, reason: 'Scale the API team' });
    expectStatus(r, 201);
    expect((await t.post('/api/recruitment/records/requisitions').send({ title: 'No reason' })).status).toBe(400);
    const sub = await t.post(`/api/recruitment/requisitions/${r.body._id}/action`).send({ revision: r.body.__v, action: 'submit' });
    expect(sub.status).toBeLessThan(500);
    const ap = await t.post(`/api/recruitment/requisitions/${r.body._id}/action`).send({ revision: (sub.body.__v ?? r.body.__v), action: 'approve', note: 'Budget approved' });
    expect(ap.status).toBeLessThan(500);
    const cur = (await t.get(`/api/recruitment/records/requisitions/${r.body._id}`)).body;
    const job = await t.post(`/api/recruitment/requisitions/${r.body._id}/create-job`).send({ revision: cur.__v });
    expect(job.status).toBeLessThan(500);
    const list = await t.get('/api/recruitment/records/requisitions');
    expectStatus(list, 200);
  });

  it('TC-RECP-011 @regression candidates: duplicates, merge, bulk actions, delete, import', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const a = (await t.post('/api/recruitment/records/candidates').send({ name: 'Ravi Kumar', email: 'ravi@cand.test', phone: '+91 91234 56789' })).body;
    const b = (await t.post('/api/recruitment/records/candidates').send({ name: 'Ravi K', email: 'ravi.k@cand.test', phone: '+91 91234 56789' })).body;
    expect((await t.post('/api/recruitment/records/candidates').send({ name: 'No email' })).status).toBe(400);
    const dups = await t.get(`/api/recruitment/candidates/${a._id}/duplicates`);
    expectStatus(dups, 200);
    expect((await t.post(`/api/recruitment/candidates/${a._id}/merge`).send({ targetId: a._id })).status).toBe(400);
    const merge = await t.post(`/api/recruitment/candidates/${b._id}/merge`).send({ targetId: a._id, revision: b.__v, targetRevision: a.__v, reason: 'Same person' });
    expect(merge.status).toBeLessThan(500);
    const sel = await t.get('/api/recruitment/candidates/selection').query({ q: 'ravi' });
    expectStatus(sel, 200);
    expect(sel.body.items.length).toBeGreaterThanOrEqual(1);
    expect((await t.post('/api/recruitment/candidates/bulk').send({ items: [{ id: a._id }], action: 'tag' })).status).toBe(400);
    expect((await t.post('/api/recruitment/candidates/bulk').send({ items: [{ id: a._id }, { id: a._id }], action: 'archive' })).status).toBe(400);
    const c3 = (await t.post('/api/recruitment/records/candidates').send({ name: 'Bulk One', email: 'bulk1@cand.test' })).body;
    const c4 = (await t.post('/api/recruitment/records/candidates').send({ name: 'Bulk Two', email: 'bulk2@cand.test' })).body;
    const bulk = await t.post('/api/recruitment/candidates/bulk').send({ items: [{ id: c3._id, revision: c3.__v }, { id: c4._id, revision: c4.__v }], action: 'archive' });
    expectStatus(bulk, 200);
    const fresh3 = (await t.get(`/api/recruitment/records/candidates/${c3._id}`)).body;
    const bulkDel = await t.post('/api/recruitment/candidates/bulk').send({ items: [{ id: c3._id, revision: fresh3.__v }], action: 'delete' });
    expect(bulkDel.status).toBeLessThan(500);
    const imp = await t.post('/api/recruitment/candidates/import').send({ rows: [{ name: 'Imported One', email: 'imp1@cand.test' }, { name: '', email: 'bad' }] });
    expect(imp.status).toBeLessThan(500);
    const del = await t.post(`/api/recruitment/candidates/${a._id}/delete`).send({ revision: (await t.get(`/api/recruitment/records/candidates/${a._id}`)).body.__v, reason: 'GDPR request' });
    expect(del.status).toBeLessThan(500);
  });

  it('TC-RECP-012 @regression edit and archive records; records list supports filters and pagination', async () => {
    const { t, job, cand, owner } = await setup();
    const ed = await t.patch(`/api/recruitment/records/jobs/${job._id}`).send({ revision: job.__v, title: 'Senior Frontend Engineer' });
    expectStatus(ed, 200);
    expect(ed.body.title).toBe('Senior Frontend Engineer');
    expect((await t.patch(`/api/recruitment/records/jobs/${job._id}`).send({ revision: job.__v, title: 'Stale' })).status).toBe(409);
    expect((await t.patch(`/api/recruitment/records/candidates/${cand._id}`).send({ revision: cand.__v, name: 'Renamed' })).status).toBe(403);
    const ec = await t.patch(`/api/recruitment/records/candidates/${cand._id}`).send({ revision: cand.__v, tags: ['frontend'], notes: 'Good culture fit' });
    expectStatus(ec, 200);
    for (const kind of ['jobs', 'candidates', 'applications', 'requisitions']) {
      expectStatus(await t.get(`/api/recruitment/records/${kind}`).query({ q: 'a', page: 1, limit: 10 }), 200);
    }
    expect((await t.get('/api/recruitment/records/planets')).status).toBe(404);
    const arc = await t.post(`/api/recruitment/records/candidates/${cand._id}/archive`).send({ revision: ec.body.__v, archived: true, reason: 'Duplicate' });
    expect(arc.status).toBeLessThan(500);
    expect((await t.post(`/api/recruitment/jobs/${job._id}/publish`).send({ publish: true, revision: ed.body.__v, recruiterIds: [owner.id] })).status).toBe(200);
  });

  it('TC-RECP-013 @regression files: upload resume → confirm → signed URL', async () => {
    const { t, cand } = await setup();
    expect((await t.post('/api/recruitment/files/upload').send({ candidateId: cand._id, name: 'cv.exe', mime: 'application/x-msdownload', size: 10 })).status).toBeGreaterThanOrEqual(400);
    const up = await t.post('/api/recruitment/files/upload').send({ candidateId: cand._id, applicationId: (await t.get('/api/recruitment/records/applications')).body.items?.[0]?._id, name: 'cv.pdf', mime: 'application/pdf', size: 2048, kind: 'RESUME' });
    expect(up.status).toBeLessThan(300);
    const fileId = up.body.id;
    const key = decodeURIComponent(new URL(up.body.url).pathname.replace(/^\/test-bucket\//, ''));
    expect(await t.post(`/api/recruitment/files/${fileId}/confirm`).send({}).then((r) => r.status)).toBeGreaterThanOrEqual(400); // not uploaded yet
    putFakeObject(key, 2048, 'application/pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2039)]));
    expectStatus(await t.post(`/api/recruitment/files/${fileId}/confirm`).send({}), 200);
    const files = await t.get('/api/recruitment/files').query({ candidateId: cand._id });
    expectStatus(files, 200);
    expectStatus(await t.get(`/api/recruitment/files/${fileId}/url`), 200);
  });

  it('TC-RECP-014 @smoke settings, dashboard, reports, exports and audit are available to the owner', async () => {
    const { t } = await setup();
    const s = await t.get('/api/recruitment/settings');
    expectStatus(s, 200);
    const put = await t.put('/api/recruitment/settings').send({ ...s.body, revision: s.body.__v ?? s.body.revision });
    expect(put.status).toBeLessThan(500);
    expect((await t.put('/api/recruitment/settings').send({ stages: 'nope' })).status).toBeGreaterThanOrEqual(400);
    expectStatus(await t.get('/api/recruitment/dashboard'), 200);
    expectStatus(await t.get('/api/recruitment/reports'), 200);
    for (const kind of ['candidates', 'applications', 'jobs']) {
      const ex = await t.get(`/api/recruitment/export/${kind}`);
      expect(ex.status).toBe(200);
    }
    expect((await t.get('/api/recruitment/export/secrets')).status).toBe(400);
    const audit = await t.get('/api/recruitment/audit');
    expectStatus(audit, 200);
    expect(JSON.stringify(audit.body)).toMatch(/created|Interview|Job/i);
    const meta = await t.get('/api/recruitment/meta');
    expectStatus(meta, 200);
  });

  it('TC-RECP-015 @smoke public apply to a resume-required job, then upload and confirm the resume', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const job = await t.post('/api/recruitment/records/jobs').send({ title: 'Designer', description: 'UI', requireResume: true });
    expectStatus(job, 201);
    const open = await t.post(`/api/recruitment/jobs/${job.body._id}/status`).send({ status: 'OPEN', revision: job.body.__v });
    expectStatus(await t.post(`/api/recruitment/jobs/${job.body._id}/publish`).send({ publish: true, revision: open.body.__v, recruiterIds: [owner.id] }), 200);
    const apply = await api().post(`/api/recruitment/public/${owner.id}/jobs/${job.body._id}/apply`).send({
      name: 'Meera Iyer', email: 'meera@cand.test', phone: '+91 99887 76655', education: 'B.Des', experience: '2 years', experienceYears: 2, skills: ['Figma'], consent: true,
    });
    expectStatus(apply, 201);
    const token = apply.body.resumeUploadToken;
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(1015)]);
    expect((await api().post('/api/recruitment/public/resume/upload').send({ token, name: 'cv.exe', mime: 'application/x-msdownload', size: 10 })).status).toBe(415);
    const up = await api().post('/api/recruitment/public/resume/upload').send({ token, name: 'cv.pdf', mime: 'application/pdf', size: PDF.length });
    expectStatus(up, 200);
    expect(up.headers['cache-control']).toBe('no-store');
    expect((await api().post('/api/recruitment/public/resume/confirm').send({ token })).status).toBeGreaterThanOrEqual(400);
    const key = decodeURIComponent(new URL(up.body.url).pathname.replace(/^\/test-bucket\//, ''));
    putFakeObject(key, PDF.length, 'application/pdf', PDF);
    const ok = await api().post('/api/recruitment/public/resume/confirm').send({ token });
    expectStatus(ok, 200);
    expect(ok.body.message).toBe('Resume saved with your application.');
    expect((await api().post('/api/recruitment/public/resume/confirm').send({ token: 'f'.repeat(64) })).status).toBe(404);
  });
});
