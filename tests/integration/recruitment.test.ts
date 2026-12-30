/**
 * Recruitment (ATS) — jobs, candidates, requisitions, the public careers page
 * and applications, access control.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createMember, missingId, FULL, READ_ONLY } from '../helpers/factories';

const applicant = (o: Record<string, any> = {}) => ({
  name: 'Kavya Rao', email: 'kavya@candidate.test', phone: '+91 98765 43210',
  education: 'B.Tech CSE', experience: '3 years building Angular apps', experienceYears: 3, skills: ['Angular', 'TypeScript'], consent: true, ...o,
});

async function openPublishedJob(token: string, recruiterId: string) {
  const job = await as(token).post('/api/recruitment/records/jobs').send({ title: 'Frontend Engineer', description: 'Build the CRM UI', salaryMin: 800000, salaryMax: 1500000 });
  expectStatus(job, 201);
  const opened = await as(token).post(`/api/recruitment/jobs/${job.body._id}/status`).send({ status: 'OPEN', revision: job.body.__v });
  expectStatus(opened, 200);
  expectStatus(await as(token).post(`/api/recruitment/jobs/${job.body._id}/publish`).send({ publish: true, revision: opened.body.__v, recruiterIds: [recruiterId] }), 200);
  return job.body;
}

describe('Recruitment (/api/recruitment)', () => {
  it('TC-REC-001 @smoke owner creates a job, opens and publishes it; it appears on the public careers page', async () => {
    const owner = await createOwner();
    const job = await openPublishedJob(owner.token, owner.id);
    const careers = await api().get(`/api/recruitment/public/${owner.id}/jobs`);
    expect(careers.status).toBe(200);
    expect(careers.body.items.map((j: any) => j.title)).toContain('Frontend Engineer');
    expect(JSON.stringify(careers.body)).not.toMatch(/salaryMax|createdBy|hiringManagerId/);
    expect(job.status).toBe('DRAFT');
  });

  it('requires a recruiter to publish and includes shared jobs in both recruiters’ candidate filters', async () => {
    const owner = await createOwner();
    const member = await createMember(owner);
    const outsider = await createOwner();
    const t = as(owner.token);
    const draft = await t.post('/api/recruitment/records/jobs').send({ title: 'Shared role', description: 'Role details' });
    expectStatus(draft, 201);
    const path = `/api/recruitment/jobs/${draft.body._id}`;
    const opened = await t.post(`${path}/status`).send({ status: 'OPEN', revision: draft.body.__v });
    expectStatus(opened, 200);
    const payload = { publish: true, revision: opened.body.__v };
    expectStatus(await t.post(`${path}/publish`).send(payload), 400);
    expectStatus(await t.post(`${path}/publish`).send({ ...payload, recruiterIds: [outsider.id] }), 400);
    const published = await t.post(`${path}/publish`).send({ ...payload, recruiterIds: [owner.id, member.id, owner.id] });
    expectStatus(published, 200);
    expect(published.body.recruiterIds).toEqual([owner.id, member.id]);

    const candidate = await t.post('/api/recruitment/records/candidates').send({ name: 'Matched candidate', email: 'candidate@matched.test' });
    expectStatus(candidate, 201);
    const application = await t.post('/api/recruitment/records/applications').send({ candidateId: candidate.body._id, jobId: opened.body._id });
    expectStatus(application, 201);
    for (const recruiterId of [owner.id, member.id]) {
      const jobs = await t.get('/api/recruitment/candidate-job-options').query({ recruiterId });
      expectStatus(jobs, 200);
      expect(jobs.body.items.map((item: any) => item._id)).toContain(opened.body._id);
      const searchedJobs = await t.get('/api/recruitment/records/jobs').query({ recruiterId, q: 'Shared' });
      expectStatus(searchedJobs, 200);
      expect(searchedJobs.body.items.map((item: any) => item._id)).toEqual([opened.body._id]);
      const filters = { jobRecruiterId: recruiterId, jobId: opened.body._id };
      const candidates = await t.get('/api/recruitment/records/candidates').query(filters);
      expectStatus(candidates, 200);
      expect(candidates.body.items.map((item: any) => item._id)).toEqual([candidate.body._id]);
      const selection = await t.get('/api/recruitment/candidates/selection').query(filters);
      expectStatus(selection, 200);
      expect(selection.body.items.map((item: any) => item._id)).toEqual([candidate.body._id]);
    }
    const results = await t.get('/api/recruitment/records/candidates').query({ jobRecruiterId: outsider.id });
    expectStatus(results, 200);
    expect(results.body.items).toEqual([]);
  });

  it('TC-REC-002 job validation: title required, max ≥ min, description before opening, only OPEN jobs publish', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/recruitment/records/jobs').send({})).status).toBe(400);
    const bad = await as(owner.token).post('/api/recruitment/records/jobs').send({ title: 'X', salaryMin: 10, salaryMax: 5 });
    expect(bad.body.message).toBe('Maximum must be at least minimum.');
    const job = (await as(owner.token).post('/api/recruitment/records/jobs').send({ title: 'No description' })).body;
    const rev = job.__v;
    expect((await as(owner.token).post(`/api/recruitment/jobs/${job._id}/publish`).send({ publish: true, revision: rev })).body.message).toBe('Only an open job can be published.');
    expect((await as(owner.token).post(`/api/recruitment/jobs/${job._id}/status`).send({ status: 'OPEN', revision: rev })).body.message).toBe('Add a job description before opening.');
    expect((await as(owner.token).post(`/api/recruitment/jobs/${job._id}/status`).send({ status: 'CLOSED', revision: rev })).body.message).toBe('Cannot change DRAFT to CLOSED.');
  });

  it('TC-REC-002b optimistic locking: a stale or missing revision is rejected with 409', async () => {
    const owner = await createOwner();
    const job = (await as(owner.token).post('/api/recruitment/records/jobs').send({ title: 'Locked', description: 'd' })).body;
    expect((await as(owner.token).post(`/api/recruitment/jobs/${job._id}/status`).send({ status: 'OPEN' })).status).toBe(409);
    expect((await as(owner.token).post(`/api/recruitment/jobs/${job._id}/status`).send({ status: 'OPEN', revision: job.__v + 5 })).status).toBe(409);
  });

  it('TC-REC-003 @smoke a candidate applies from the careers page (consent required, profile validated)', async () => {
    const owner = await createOwner();
    const job = await openPublishedJob(owner.token, owner.id);
    const url = `/api/recruitment/public/${owner.id}/jobs/${job._id}/apply`;
    expect((await api().post(url).send(applicant({ consent: false }))).body.message).toBe('Consent to process this application is required.');
    expect((await api().post(url).send(applicant({ education: '' }))).body.message).toBe('Education is required.');
    expect((await api().post(url).send(applicant({ skills: [] }))).body.message).toBe('Add at least one skill.');
    const res = await api().post(url).send(applicant());
    expectStatus(res, 201);
    const apps = await as(owner.token).get('/api/recruitment/records/applications');
    expect(apps.status).toBe(200);
    expect(JSON.stringify(apps.body)).toContain('Kavya Rao');
  });

  it('TC-REC-004 drafts / unknown jobs / other workspaces do not accept applications', async () => {
    const owner = await createOwner();
    const draft = (await as(owner.token).post('/api/recruitment/records/jobs').send({ title: 'Draft job' })).body;
    expect((await api().post(`/api/recruitment/public/${owner.id}/jobs/${draft._id}/apply`).send(applicant())).status).toBe(404);
    const job = await openPublishedJob(owner.token, owner.id);
    const other = await createOwner();
    expect((await api().post(`/api/recruitment/public/${other.id}/jobs/${job._id}/apply`).send(applicant())).status).toBe(404);
  });

  it('TC-REC-005 candidates & requisitions: required fields', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/recruitment/records/candidates').send({ name: 'No Email' })).body.message).toBe('Candidate name and email are required.');
    expect((await as(owner.token).post('/api/recruitment/records/requisitions').send({ title: 'Need a dev' })).status).toBe(400);
    expect((await as(owner.token).post('/api/recruitment/records/unicorns').send({})).status).toBe(404);
  });

  it('TC-REC-006 RBAC + isolation: no recruitment access → 403; read-only can view but not create; other workspace → 404', async () => {
    const owner = await createOwner();
    const none = await createMember(owner, { permissions: {} });
    const reader = await createMember(owner, { permissions: { recruitment: READ_ONLY } });
    const job = await openPublishedJob(owner.token, owner.id);
    expect((await as(none.token).get('/api/recruitment/records/jobs')).status).toBe(403);
    expect((await as(reader.token).get('/api/recruitment/records/jobs')).status).toBe(200);
    expect((await as(reader.token).post('/api/recruitment/records/jobs').send({ title: 'X' })).status).toBe(403);
    expect((await as((await createOwner()).token).get(`/api/recruitment/records/jobs/${job._id}`)).status).toBe(404);
    expect((await as(owner.token).get(`/api/recruitment/records/jobs/${missingId()}`)).status).toBe(404);
  });

  it('TC-REC-007 an Admin member can open recruitment settings, reports and audit', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    for (const url of ['/api/recruitment/settings', '/api/recruitment/reports', '/api/recruitment/audit', '/api/recruitment/dashboard']) {
      expect((await as(admin.token).get(url)).status).toBe(200);
    }
  });

  it('TC-REC-008 responses are never cached (Cache-Control: no-store)', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).get('/api/recruitment/meta');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
