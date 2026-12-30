import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import { publicProfile, recruitmentUpdates, visibleProfile, snapshotProfile } from '../src/utils/recruitmentProfile';
import { Candidate, Application, Job, Settings, ResumeGrant, PublicAttempt } from '../src/models/Recruitment';
import User from '../src/models/User';

const submitted = { name: 'Applicant', email: 'APPLICANT@example.test', phone: '9000000000', location: 'Delhi', skills: 'React, JavaScript', experienceYears: 2, education: 'BSc, Example University, 2024', experience: 'Frontend Developer, Example Ltd, 2024–present', currentCompany: 'Example Ltd', currentDesignation: 'Frontend Developer', noticePeriodDays: 30, availability: 'Next month', currentSalary: 600000, expectedSalary: 800000, compensationCurrency: 'INR', consent: true };
test('public profile validates background, limits and freshers while ignoring internal fields', () => {
  const p = publicProfile({ ...submitted, notes: 'Not allowed', talentPool: true });
  assert.equal(p.email, 'applicant@example.test'); assert.deepEqual(p.skills, ['React', 'JavaScript']);
  assert.equal(p.notes, undefined); assert.equal(p.talentPool, undefined);
  assert.equal(publicProfile({ ...submitted, experienceYears: 0, experience: 'Fresher' }).experienceYears, 0);
  for (const patch of [{ education: '' }, { experience: '' }, { skills: '' }, { experienceYears: -1 }, { noticePeriodDays: 4000 }, { currentSalary: -1 }]) assert.throws(() => publicProfile({ ...submitted, ...patch }));
});
test('staff updates cannot change candidate identity, background or compensation', () => {
  for (const key of ['name', 'email', 'phone', 'education', 'experience', 'skills', 'currentSalary', 'availability', 'profileSnapshot', 'profileOrigin']) assert.throws(() => recruitmentUpdates({ revision: 0, [key]: 'changed' }), (error: any) => error.status === 403);
  assert.deepEqual(recruitmentUpdates({ revision: 0, notes: 'Screening note', tags: ['Priority'], talentPool: true }), { notes: 'Screening note', tags: ['Priority'], talentPool: true });
});
test('profile copies are isolated and compensation is removed from restricted views', () => {
  const p = publicProfile(submitted), snapshot = snapshotProfile(p); snapshot.skills.push('New');
  assert.deepEqual(p.skills, ['React', 'JavaScript']);
  const restricted = visibleProfile(p, false); assert.equal(restricted.currentSalary, undefined); assert.equal(restricted.expectedSalary, undefined);
  assert.equal(p.currentSalary, 600000); assert.equal(visibleProfile(p, true).currentSalary, 600000);
});

test('owner-mode HTTP routes protect submitted profiles, retain application copies and restrict salary data', async (t) => {
  // Isolated in-memory model doubles exercise the real routes without a database.
  // Existing recruitment.test.ts remains the database-backed workflow suite.
  const auth = require('../src/middleware/auth');
  const entitlements = require('../src/services/entitlementService');
  const workspace = new mongoose.Types.ObjectId(), candidates: any[] = [], applications: any[] = [];
  const job1 = new Job({ _id: new mongoose.Types.ObjectId(), workspaceId: workspace, title: 'Developer', status: 'OPEN', published: true, requireResume: true, description: 'Build applications' });
  const job2 = new Job({ _id: new mongoose.Types.ObjectId(), workspaceId: workspace, title: 'Engineer', status: 'OPEN', published: true, description: 'Build APIs' });
  let compensation = true;
  mock.method(auth, 'requireWorkspaceUser', (req: any, _res: any, next: any) => { req.workspaceId = workspace; req.userId = workspace; req.accountType = 'owner'; next(); });
  mock.method(auth, 'requirePermission', () => (_req: any, _res: any, next: any) => next());
  mock.method(auth, 'hasModulePermission', async (_req: any, key: string) => key !== 'recruitmentOffers' || compensation);
  mock.method(entitlements, 'planLimitsEnforced', () => false);
  mock.method(PublicAttempt, 'findOneAndUpdate', async () => ({ count: 1 }));
  mock.method(Settings, 'findOne', async () => null);
  mock.method(ResumeGrant, 'create', async () => ({}));
  mock.method(User, 'findById', () => ({ select: async () => ({ name: 'Test owner' }) }));
  const match = (record: any, query: any) => Object.entries(query).every(([key, value]) => String(record[key]) === String(value));
  mock.method(Job, 'findOne', async (query: any) => [job1, job2].find((job) => match(job, query)) || null);
  mock.method(Job, 'find', () => ({ select: async () => [job1, job2] }));
  mock.method(Candidate, 'findOne', async (query: any) => candidates.find((c) => match(c, query)) || null);
  mock.method(Candidate, 'find', () => ({ select: async () => candidates }));
  mock.method(Candidate, 'create', async (data: any) => { const c: any = new Candidate({ ...data, __v: 0 }); await c.validate(); c.save = async () => { c.__v++; return c; }; candidates.push(c); return c; });
  mock.method(Application, 'findOne', async (query: any) => applications.find((a) => match(a, query)) || null);
  mock.method(Application, 'find', (query: any) => ({ sort: async () => applications.filter((a) => match(a, query)) }));
  // The candidate list/detail attaches a hiring summary with ONE grouped query ($match candidateId in …, $group by candidate/stage/status).
  mock.method(Application, 'aggregate', async (pipeline: any[]) => {
    const ids = (pipeline[0].$match.candidateId.$in as any[]).map(String);
    const groups = new Map<string, any>();
    for (const a of applications.filter((x) => ids.includes(String(x.candidateId)))) {
      const k = [a.candidateId, a.stage, a.status].map(String).join('|');
      const g = groups.get(k) || { _id: { candidateId: a.candidateId, stage: a.stage, status: a.status }, count: 0, hiredAt: a.hiredAt };
      g.count += 1; groups.set(k, g);
    }
    return [...groups.values()];
  });
  mock.method(Application, 'updateOne', async (query: any, update: any) => {
    if (applications.some((a) => match(a, query))) return { upsertedId: null };
    const a: any = new Application({ ...query, ...update.$setOnInsert, __v: 0 }); await a.validate(); a.save = async () => { a.__v++; return a; }; applications.push(a); return { upsertedId: a._id };
  });
  const router = require('../src/routes/recruitment').default;
  const server = express().use(express.json()).use('/api/recruitment', router).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.on('listening', resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); mock.restoreAll(); });
  const base = 'http://127.0.0.1:' + (server.address() as any).port + '/api/recruitment';
  const call = async (method: string, path: string, body?: any) => { const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json() as any }; };
  const path1 = `/public/${workspace}/jobs/${job1._id}/apply`;
  let r = await call('POST', path1, submitted); assert.equal(r.status, 201, JSON.stringify(r.data)); assert.ok(r.data.resumeUploadToken);
  assert.equal(candidates[0].education, submitted.education); assert.equal(applications[0].profileSnapshot.experience, submitted.experience);
  r = await call('POST', path1, { ...submitted, education: 'Changed education' }); assert.equal(r.status, 201); assert.equal(r.data.resumeUploadToken, undefined);
  assert.equal(applications.length, 1); assert.equal(applications[0].profileSnapshot.education, submitted.education);
  r = await call('POST', `/public/${workspace}/jobs/${job2._id}/apply`, { ...submitted, education: 'New qualification' }); assert.equal(r.status, 201);
  assert.equal(candidates.length, 1); assert.equal(candidates[0].education, submitted.education); assert.equal(applications[1].profileSnapshot.education, 'New qualification');
  r = await call('PATCH', `/records/candidates/${candidates[0]._id}`, { revision: 0, name: 'Owner edit' }); assert.equal(r.status, 403); assert.equal(candidates[0].name, 'Applicant');
  r = await call('PATCH', `/records/candidates/${candidates[0]._id}`, { revision: 0, notes: 'Internal note', talentPool: true }); assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(candidates[0].notes, 'Internal note');
  r = await call('GET', `/records/applications/${applications[0]._id}`); assert.equal(r.status, 200); assert.equal(r.data.candidateProfile.education, submitted.education); assert.equal(r.data.candidateProfile.currentSalary, 600000);
  compensation = false;
  r = await call('GET', `/records/applications/${applications[0]._id}`); assert.equal(r.status, 200); assert.equal(r.data.candidateProfile.currentSalary, undefined); assert.equal(r.data.profileSnapshot.expectedSalary, undefined);
  r = await call('POST', `/applications/${applications[0]._id}/action`, { revision: 0, action: 'evaluate', decision: 'SELECT', note: 'Skipping screening' }); assert.equal(r.status, 409);
  // Review a real embedded interview through the HTTP endpoints.
  const a = applications[0]; a.stage = 'INTERVIEW_1'; a.screening = { recommendation: 'SHORTLIST' };
  a.interviews.push({ type: 'Video', stage: 'INTERVIEW_1', status: 'CONFIRMED', start: new Date(Date.now() + 86400000), end: new Date(Date.now() + 90000000), participants: [workspace] });
  const i = a.interviews[0], interviewPath = `/applications/${a._id}/interviews/${i._id}`;
  const feedback = { action: 'feedback', overall: 4, technical: 4, communication: 4, competency: 4, behavior: 4, recommendation: 'YES', comments: 'Ready for selection' };
  r = await call('POST', interviewPath, { revision: a.__v, status: 'COMPLETED' }); assert.equal(r.status, 400);
  r = await call('POST', interviewPath, { revision: a.__v, ...feedback }); assert.equal(r.status, 409);
  r = await call('POST', `/applications/${a._id}/action`, { revision: a.__v, action: 'evaluate', decision: 'SELECT', note: 'Too early' }); assert.equal(r.status, 409);
  i.start = new Date(Date.now() - 7200000); i.end = new Date(Date.now() - 3600000);
  r = await call('POST', interviewPath, { revision: a.__v, status: 'COMPLETED' }); assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await call('POST', `/applications/${a._id}/action`, { revision: a.__v, action: 'evaluate', decision: 'SELECT', note: 'Missing review' }); assert.equal(r.status, 409);
  i.participants = [new mongoose.Types.ObjectId()];
  r = await call('POST', interviewPath, { revision: a.__v, ...feedback }); assert.equal(r.status, 403);
  i.participants = [workspace];
  r = await call('POST', interviewPath, { revision: a.__v, ...feedback }); assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await call('POST', interviewPath, { revision: a.__v, ...feedback }); assert.equal(r.status, 409);
  r = await call('POST', `/applications/${a._id}/action`, { revision: a.__v, action: 'evaluate', decision: 'SELECT', note: 'Feedback reviewed' }); assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.stage, 'SELECTED');

});
