import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';

/**
 * Publishing pipeline against a REAL MongoDB (the Jest integration project's in-memory replica set) — atomic claims,
 * unique indexes, leases and idempotency cannot be meaningfully stubbed. The shared setup (tests/setup/integration.ts)
 * connects, builds indexes for every model registered at import time, and wipes the database before each test, so
 * every service/model below is required at the top of this file.
 */
Object.assign(process.env, { TOKEN_ENCRYPTION_KEY: 't'.repeat(40) });

/* eslint-disable @typescript-eslint/no-var-requires */
const load = () => ({
  Post: require('../../src/models/MarketingPost').default, Job: require('../../src/models/MarketingPublishingJob').default, Attempt: require('../../src/models/MarketingPublishingAttempt').default,
  Conn: require('../../src/models/MarketingConnection').default, Media: require('../../src/models/MarketingMedia').default, Settings: require('../../src/models/MarketingSettings').default,
  svc: require('../../src/services/marketing/publishingService'), worker: require('../../src/services/marketing/publishingWorker'),
  conns: require('../../src/services/marketing/connectionService'), sandbox: require('../../src/services/marketing/providers/sandbox'),
  idem: require('../../src/services/marketing/idempotency'), settingsSvc: require('../../src/services/marketing/settingsService'),
  models: ['MarketingPost', 'MarketingPublishingJob', 'MarketingPublishingAttempt', 'MarketingConnection', 'MarketingSettings', 'MarketingIdempotency', 'MarketingAuditEvent', 'MarketingMedia', 'Notification']
    .map((m) => { try { return require(`../../src/models/${m}`).default; } catch { return null; } }).filter(Boolean),
});
const M = load();

const newId = () => new mongoose.Types.ObjectId().toString();
const actor = (id = newId()) => ({ id, model: 'TeamMember' as const, isOwner: false });
const ctxFor = (ws: string, a = actor()) => ({ workspaceId: ws, actor: a, requestId: 'req_test' });
const future = (mins = 30) => new Date(Date.now() + mins * 60_000).toISOString();

async function sandboxConn(ws: string, name = 'Sbx') {
  const [c] = await M.conns.upsertDiscovered(ctxFor(ws), 'sandbox', [{ provider: 'sandbox', providerAccountId: `sbx_${newId()}`, displayName: name, accountType: 'channel', accessToken: 'tok', scopes: [], metadata: {} }], null, [true]);
  return c;
}
/** A workspace that does NOT require approval, unless the test wants it to. */
async function workspace(requireApproval = false) {
  const ws = newId();
  const s = await M.settingsSvc.getSettings(ws);
  await M.Settings.updateOne({ _id: s._id }, { $set: { 'approval.requireForAll': requireApproval } });
  return ws;
}
async function draft(ws: string, conns: any[], caption = `Hello ${newId()}`, extra: any = {}) {
  return M.svc.createPost(ctxFor(ws), { title: 'T', contentType: 'text', targets: conns.map((c: any) => ({ connectionId: String(c._id), caption })), ...extra });
}
const makeDue = (postId: any) => M.Job.updateMany({ postId, status: 'queued' }, { $set: { nextAttemptAt: new Date(Date.now() - 1000), runAt: new Date(Date.now() - 1000) } });
const reload = (id: any) => M.Post.findById(id);

test('happy path: draft → schedule → worker publishes → published, and a second tick does nothing', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c]);
  const sched = await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  assert.equal(sched.status, 'scheduled'); assert.equal(sched.targets[0].status, 'scheduled');
  assert.equal(await M.Job.countDocuments({ postId: post._id, status: 'queued' }), 1);
  assert.equal(await M.worker.processDueJobs(), 0, 'not due yet — nothing runs early');
  await makeDue(post._id);
  assert.equal(await M.worker.processDueJobs(), 1);
  const done = await reload(post._id);
  assert.equal(done.status, 'published');
  assert.match(done.targets[0].providerPostId, /^sandbox_/);
  assert.ok(done.targets[0].publishedAt);
  assert.equal(await M.worker.processDueJobs(), 0);
  assert.ok((await M.Attempt.find({ jobId: (await M.Job.findOne({ postId: post._id }))._id })).every((a: any) => a.outcome === 'success'));
  assert.ok(done.history.some((h: any) => h.action === 'target_published'));
});

test('approval gate: cannot schedule unapproved; requester cannot self-approve; a different person can; editing resets approval', async () => {
  const ws = await workspace(true); const c = await sandboxConn(ws);
  const author = actor();
  const post = await M.svc.createPost(ctxFor(ws, author), { title: 'T', contentType: 'text', targets: [{ connectionId: String(c._id), caption: 'needs approval please' }] });
  await assert.rejects(M.svc.schedulePost(ctxFor(ws, author), String(post._id), { scheduledAt: future() }), (e: any) => e.code === 'APPROVAL_REQUIRED');
  await assert.rejects(M.svc.publishNow(ctxFor(ws, author), String(post._id)), (e: any) => e.code === 'APPROVAL_REQUIRED');
  await M.svc.requestApproval(ctxFor(ws, author), String(post._id));
  await assert.rejects(M.svc.approvePost(ctxFor(ws, author), String(post._id), { canSelfApprove: false }), (e: any) => e.code === 'FORBIDDEN');
  const reviewer = actor();
  const approved = await M.svc.approvePost(ctxFor(ws, reviewer), String(post._id), { canSelfApprove: false });
  assert.equal(approved.status, 'approved'); assert.equal(String(approved.approval.approvedBy), reviewer.id);
  const scheduled = await M.svc.schedulePost(ctxFor(ws, author), String(post._id), { scheduledAt: future() });
  assert.equal(scheduled.status, 'scheduled');
  // Edit the content of an approved+scheduled post: the approval was for the OLD text.
  const edited = await M.svc.updatePost(ctxFor(ws, author), String(post._id), { targets: [{ connectionId: String(c._id), caption: 'completely different text' }] }, scheduled.version);
  assert.equal(edited.status, 'draft'); assert.equal(edited.approval.approvedAt, null);
  assert.equal(await M.Job.countDocuments({ postId: post._id, status: 'queued' }), 0, 'its job was cancelled');
  await assert.rejects(M.svc.schedulePost(ctxFor(ws, author), String(post._id), { scheduledAt: future() }), (e: any) => e.code === 'APPROVAL_REQUIRED');
  // an owner may approve their own
  await M.svc.requestApproval(ctxFor(ws, author), String(post._id));
  assert.equal((await M.svc.approvePost(ctxFor(ws, author), String(post._id), { canSelfApprove: true })).status, 'approved');
  // rejection sends it back with a reason
  const p2 = await M.svc.createPost(ctxFor(ws, author), { title: 'T2', contentType: 'text', targets: [{ connectionId: String(c._id), caption: 'second post body here' }] });
  await M.svc.requestApproval(ctxFor(ws, author), String(p2._id));
  const rej = await M.svc.rejectPost(ctxFor(ws, reviewer), String(p2._id), 'Typo in line 2');
  assert.equal(rej.status, 'draft'); assert.equal(rej.approval.rejectedReason, 'Typo in line 2');
});

test('transient failure: retried with backoff (not immediately), then succeeds; attempts are journaled', async () => {
  M.sandbox.resetSandbox();
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c], `retry me ${newId()} [[fail:transient]]`);
  await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  await makeDue(post._id); await M.worker.processDueJobs();
  const job = await M.Job.findOne({ postId: post._id });
  assert.equal(job.status, 'queued'); assert.equal(job.attempts, 1); assert.equal(job.lastErrorClass, 'transient');
  assert.ok(job.nextAttemptAt.getTime() > Date.now(), 'backoff pushed the next attempt into the future');
  assert.equal(await M.worker.processDueJobs(), 0, 'it does not retry before its time');
  assert.equal((await reload(post._id)).targets[0].status, 'scheduled');
  await M.Job.updateOne({ _id: job._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1) } });
  await M.worker.processDueJobs();
  assert.equal((await reload(post._id)).status, 'published');
  const attempts = await M.Attempt.find({ jobId: job._id }).sort({ attemptNo: 1 });
  assert.deepEqual(attempts.map((a: any) => [a.attemptNo, a.outcome]), [[1, 'transient_error'], [2, 'success']]);
});

test('auth failure: no retry, dead-lettered, connection flagged, retry refused until reconnect', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c], `auth ${newId()} [[fail:auth]]`);
  await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  await makeDue(post._id); await M.worker.processDueJobs();
  const job = await M.Job.findOne({ postId: post._id });
  assert.equal(job.status, 'dead'); assert.ok(job.deadLetteredAt); assert.equal(job.attempts, 1);
  const p = await reload(post._id);
  assert.equal(p.status, 'failed'); assert.equal(p.targets[0].errorCode, 'CONNECTION_REAUTH_REQUIRED');
  assert.ok(!/token|EAA/i.test(p.targets[0].errorMessageSafe));
  assert.equal((await M.Conn.findById(c._id)).status, 'needs_reauth');
  await assert.rejects(M.svc.retryTarget(ctxFor(ws), String(post._id), String(p.targets[0]._id)), (e: any) => ['CONNECTION_REAUTH_REQUIRED', 'VALIDATION_ERROR'].includes(e.code));
  // and nothing new can be scheduled to a connection that needs reauth
  const p2 = await draft(ws, [c]);
  await assert.rejects(M.svc.schedulePost(ctxFor(ws), String(p2._id), { scheduledAt: future() }), (e: any) => e.code === 'CONNECTION_REAUTH_REQUIRED');
});

test('retries are bounded: a permanently-transient failure ends dead after maxAttempts', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c]);
  await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  await M.Job.updateOne({ postId: post._id }, { $set: { maxAttempts: 2 } });
  const adapter = M.sandbox.sandboxAdapter; const original = adapter.publish;
  adapter.publish = async () => { const { ProviderHttpError } = require('../../src/services/marketing/providers/types'); throw new ProviderHttpError({ status: 503, idempotentCall: true }); };
  try {
    for (let i = 0; i < 3; i++) { await makeDue(post._id); await M.worker.processDueJobs(); }
    const job = await M.Job.findOne({ postId: post._id });
    assert.equal(job.status, 'dead'); assert.equal(job.attempts, 2);
    assert.equal((await reload(post._id)).status, 'failed');
  } finally { adapter.publish = original; }
});

test('uncertain outcome is NEVER auto-retried; a person resolves it (retry / mark published)', async () => {
  M.sandbox.resetSandbox();
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c], `lost response ${newId()} [[fail:uncertain]]`);
  await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  await makeDue(post._id); await M.worker.processDueJobs();
  const job = await M.Job.findOne({ postId: post._id });
  assert.equal(job.status, 'uncertain');
  assert.equal(await M.worker.processDueJobs(), 0, 'the worker leaves it alone');
  const p = await reload(post._id);
  assert.equal(p.targets[0].status, 'failed');
  await assert.rejects(M.svc.retryTarget(ctxFor(ws), String(post._id), String(p.targets[0]._id)), (e: any) => e.code === 'INVALID_STATE');
  const resolved = await M.svc.resolveUncertain(ctxFor(ws), String(job._id), 'published', 'FB_123');
  assert.equal(resolved.status, 'published'); assert.equal(resolved.targets[0].providerPostId, 'FB_123');
  await assert.rejects(M.svc.resolveUncertain(ctxFor(ws), String(job._id), 'retry'), (e: any) => e.code === 'INVALID_STATE', 'a decision can only be made once');

  const post2 = await draft(ws, [c], `lost again ${newId()} [[fail:uncertain]]`);
  await M.svc.schedulePost(ctxFor(ws), String(post2._id), { scheduledAt: future() });
  await makeDue(post2._id); await M.worker.processDueJobs();
  const j2 = await M.Job.findOne({ postId: post2._id });
  await M.svc.resolveUncertain(ctxFor(ws), String(j2._id), 'retry');
  assert.equal(await M.Job.countDocuments({ postId: post2._id, status: 'queued' }), 1);
  assert.equal((await M.Job.countDocuments({ postId: post2._id })), 2);
  await M.worker.processDueJobs();
  assert.equal((await reload(post2._id)).status, 'published');
  assert.equal(new Set((await M.Job.find({ postId: post2._id })).map((j: any) => j.idempotencyKey)).size, 2, 'every job has its own idempotency key');
});

test('crash recovery: a lapsed lease with a half-finished attempt is reconciled, not blindly republished', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  // (a) the crash left no provider handle → we cannot know → uncertain, NOT republished
  const a = await draft(ws, [c], `crash-a ${newId()}`);
  await M.svc.schedulePost(ctxFor(ws), String(a._id), { scheduledAt: future() });
  const ja = await M.Job.findOne({ postId: a._id });
  await M.Job.updateOne({ _id: ja._id }, { $set: { status: 'running', attempts: 1, leaseUntil: new Date(Date.now() - 60_000), nextAttemptAt: new Date(Date.now() - 60_000) } });
  await M.Attempt.create({ workspaceId: ws, jobId: ja._id, attemptNo: 1, correlationId: 'x', outcome: 'started' });
  await M.worker.processDueJobs();
  assert.equal((await M.Job.findById(ja._id)).status, 'uncertain');
  assert.equal((await reload(a._id)).targets[0].providerPostId, null, 'nothing was published a second time');
  assert.equal((await M.Attempt.findOne({ jobId: ja._id, attemptNo: 1 })).outcome, 'uncertain');
  // (b) the crash left a provider handle and the platform says "not published" → safe to resume
  const b = await draft(ws, [c], `crash-b ${newId()}`);
  await M.svc.schedulePost(ctxFor(ws), String(b._id), { scheduledAt: future() });
  const jb = await M.Job.findOne({ postId: b._id });
  await M.Job.updateOne({ _id: jb._id }, { $set: { status: 'running', attempts: 1, providerRequestRef: 'CONT1', leaseUntil: new Date(Date.now() - 60_000), nextAttemptAt: new Date(Date.now() - 60_000) } });
  await M.Attempt.create({ workspaceId: ws, jobId: jb._id, attemptNo: 1, correlationId: 'y', outcome: 'started' });
  await M.worker.processDueJobs();
  assert.equal((await reload(b._id)).status, 'published');
  // a lease that has NOT lapsed is left alone
  const c3 = await draft(ws, [c], `crash-c ${newId()}`);
  await M.svc.schedulePost(ctxFor(ws), String(c3._id), { scheduledAt: future() });
  await M.Job.updateOne({ postId: c3._id }, { $set: { status: 'running', attempts: 1, leaseUntil: new Date(Date.now() + 60_000), nextAttemptAt: new Date(Date.now() - 60_000) } });
  assert.equal(await M.worker.processDueJobs(), 0);
});

test('provider still processing (video): job waits with its handle and completes later, without burning a failure', async () => {
  M.sandbox.resetSandbox();
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c], `slow video ${newId()} [[pending]]`);
  await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  await makeDue(post._id); await M.worker.processDueJobs();
  let job = await M.Job.findOne({ postId: post._id });
  assert.equal(job.status, 'queued'); assert.equal(job.providerRequestRef, 'sandbox_container');
  assert.equal((await reload(post._id)).targets[0].status, 'scheduled', 'not marked failed');
  await makeDue(post._id); await M.worker.processDueJobs();
  assert.equal((await reload(post._id)).status, 'published');
});

test('cancel before the platform is asked: jobs are cancelled and nothing is sent; published posts cannot be cancelled', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c]);
  await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  const cancelled = await M.svc.cancelPost(ctxFor(ws), String(post._id));
  assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.targets[0].status, 'cancelled');
  await makeDue(post._id);
  assert.equal(await M.worker.processDueJobs(), 0);
  assert.equal((await M.Job.findOne({ postId: post._id })).status, 'cancelled');
  assert.equal((await M.svc.restorePost(ctxFor(ws), String(post._id))).status, 'draft');
  const p2 = await draft(ws, [c]);
  await M.svc.publishNow(ctxFor(ws), String(p2._id)); await M.worker.processDueJobs();
  await assert.rejects(M.svc.cancelPost(ctxFor(ws), String(p2._id)), (e: any) => e.code === 'POST_ALREADY_PUBLISHED');
  await assert.rejects(M.svc.updatePost(ctxFor(ws), String(p2._id), { title: 'x' }, undefined), (e: any) => e.code === 'POST_ALREADY_PUBLISHED');
  await assert.rejects(M.svc.publishNow(ctxFor(ws), String(p2._id)), (e: any) => e.code === 'POST_ALREADY_PUBLISHED');
});

test('calendar drag: rescheduling replaces the job, never leaves two, and uses a new idempotency key', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c]);
  const s = await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future(30) });
  const k1 = (await M.Job.findOne({ postId: post._id })).idempotencyKey;
  const moved = await M.svc.updatePost(ctxFor(ws), String(post._id), { scheduledAt: future(120) }, s.version);
  assert.equal(moved.status, 'scheduled'); assert.equal(moved.approval.required, false);
  const jobs = await M.Job.find({ postId: post._id }).sort({ createdAt: 1 });
  assert.equal(jobs.length, 2); assert.deepEqual(jobs.map((j: any) => j.status), ['cancelled', 'queued']);
  assert.notEqual(jobs[1].idempotencyKey, k1);
  assert.ok(jobs[1].runAt.getTime() > Date.now() + 100 * 60_000);
  await assert.rejects(M.svc.updatePost(ctxFor(ws), String(post._id), { scheduledAt: new Date(Date.now() - 1e6).toISOString() }, moved.version), (e: any) => e.code === 'VALIDATION_ERROR');
});

test('optimistic locking: a stale version is refused, current version succeeds', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c]);
  const v1 = post.version;
  await M.svc.updatePost(ctxFor(ws), String(post._id), { title: 'Mine' }, v1);
  await assert.rejects(M.svc.updatePost(ctxFor(ws), String(post._id), { title: 'Theirs' }, v1), (e: any) => e.code === 'VERSION_CONFLICT');
  assert.equal((await reload(post._id)).title, 'Mine');
});

test('partial success: one channel publishes, the other fails → partially_published; only the failed one is touched', async () => {
  const ws = await workspace(); const a = await sandboxConn(ws, 'A'); const b = await sandboxConn(ws, 'B');
  const post = await M.svc.createPost(ctxFor(ws), { title: 'T', contentType: 'text', targets: [{ connectionId: String(a._id), caption: `fine ${newId()}` }, { connectionId: String(b._id), caption: `bad ${newId()} [[fail:validation]]` }] });
  await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  await makeDue(post._id); await M.worker.processDueJobs();
  const p = await reload(post._id);
  assert.equal(p.status, 'partially_published');
  assert.deepEqual(p.targets.map((t: any) => t.status), ['published', 'failed']);
  assert.equal(p.targets[1].errorCode, 'PROVIDER_REJECTED');
  const publishedId = p.targets[0].providerPostId; const jobsA = await M.Job.countDocuments({ postId: post._id, targetId: p.targets[0]._id });
  // the published channel is locked …
  await assert.rejects(M.svc.updatePost(ctxFor(ws), String(post._id), { targets: [{ connectionId: String(a._id), caption: 'rewritten after publishing' }, { connectionId: String(b._id), caption: 'x' }] }, p.version), (e: any) => e.code === 'POST_ALREADY_PUBLISHED');
  await assert.rejects(M.svc.updatePost(ctxFor(ws), String(post._id), { targets: [{ connectionId: String(b._id), caption: 'dropping A' }] }, p.version), (e: any) => e.code === 'POST_ALREADY_PUBLISHED');
  // … the failed one can be fixed, and "publish" then queues ONLY that channel
  const fixed = await M.svc.updatePost(ctxFor(ws), String(post._id), { targets: [{ connectionId: String(a._id), caption: p.targets[0].caption }, { connectionId: String(b._id), caption: `fixed ${newId()}` }] }, p.version);
  assert.equal(fixed.status, 'partially_published'); assert.deepEqual(fixed.targets.map((t: any) => t.status), ['published', 'pending']);
  await M.svc.publishNow(ctxFor(ws), String(post._id));
  assert.equal(await M.Job.countDocuments({ postId: post._id, targetId: p.targets[0]._id }), jobsA, 'the published channel got no new job');
  await M.worker.processDueJobs();
  const final = await reload(post._id);
  assert.equal(final.status, 'published');
  assert.equal(final.targets[0].providerPostId, publishedId, 'the first channel was not touched');
});

test('tenant isolation: another workspace cannot see, edit, or target this one\'s posts and accounts', async () => {
  const wsA = await workspace(); const wsB = await workspace();
  const ca = await sandboxConn(wsA); const cb = await sandboxConn(wsB);
  const post = await draft(wsA, [ca]);
  await assert.rejects(M.svc.loadPost(wsB, String(post._id)), (e: any) => e.code === 'RESOURCE_NOT_FOUND');
  await assert.rejects(M.svc.updatePost(ctxFor(wsB), String(post._id), { title: 'x' }, undefined), (e: any) => e.code === 'RESOURCE_NOT_FOUND');
  await assert.rejects(M.svc.cancelPost(ctxFor(wsB), String(post._id)), (e: any) => e.code === 'RESOURCE_NOT_FOUND');
  // B tries to publish to A's account by guessing its id
  await assert.rejects(M.svc.createPost(ctxFor(wsB), { title: 'x', contentType: 'text', targets: [{ connectionId: String(ca._id), caption: 'steal' }] }), (e: any) => e.code === 'RESOURCE_NOT_FOUND');
  await assert.rejects(M.conns.loadConnection(wsB, String(ca._id)), (e: any) => e.code === 'RESOURCE_NOT_FOUND');
  await assert.rejects(M.conns.disconnect(ctxFor(wsB), String(ca._id)), (e: any) => e.code === 'RESOURCE_NOT_FOUND');
  assert.equal((await M.Conn.findById(ca._id)).status, 'connected');
  assert.ok(cb);
});

test('concurrent workers never claim the same job twice', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) { const p = await draft(ws, [c]); await M.svc.schedulePost(ctxFor(ws), String(p._id), { scheduledAt: future() }); await makeDue(p._id); ids.push(String(p._id)); }
  const claimed = (await Promise.all(Array.from({ length: 12 }, () => M.worker.claimJob()))).filter(Boolean).filter((j: any) => ids.includes(String(j.postId)));
  assert.equal(new Set(claimed.map((j: any) => String(j._id))).size, claimed.length, 'no job claimed twice');
  assert.equal(claimed.length, 4);
  assert.ok(claimed.every((j: any) => j.attempts === 1));
});

test('disconnecting an account cancels its queued posts and keeps the others', async () => {
  const ws = await workspace(); const a = await sandboxConn(ws, 'A'); const b = await sandboxConn(ws, 'B');
  const pa = await draft(ws, [a]); const pb = await draft(ws, [b]); const both = await draft(ws, [a, b]);
  for (const p of [pa, pb, both]) await M.svc.schedulePost(ctxFor(ws), String(p._id), { scheduledAt: future() });
  const r = await M.conns.disconnect(ctxFor(ws), String(a._id));
  assert.equal(r.cancelledPosts, 2);
  assert.equal((await reload(pa._id)).status, 'cancelled');
  assert.equal((await reload(pb._id)).status, 'scheduled');
  assert.deepEqual((await reload(both._id)).targets.map((t: any) => t.status), ['cancelled', 'scheduled']);
  const gone = await M.Conn.findById(a._id).select('+accessTokenCipher');
  assert.equal(gone.status, 'disconnected'); assert.equal(gone.accessTokenCipher, null, 'the stored token is wiped');
  await assert.rejects(draft(ws, [gone]), (e: any) => e.code === 'RESOURCE_NOT_FOUND');
});

test('provider pause is a live kill switch: queued jobs wait (not fail) and resume when lifted', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const post = await draft(ws, [c]);
  await M.svc.schedulePost(ctxFor(ws), String(post._id), { scheduledAt: future() });
  await M.Settings.updateOne({ workspaceId: ws }, { $set: { pausedProviders: ['sandbox'] } });
  await makeDue(post._id); await M.worker.processDueJobs();
  let job = await M.Job.findOne({ postId: post._id });
  assert.equal(job.status, 'queued'); assert.equal(job.attempts, 0, 'a pause does not burn an attempt'); assert.equal(job.lastErrorCode, 'MARKETING_PAUSED');
  assert.equal((await reload(post._id)).targets[0].status, 'scheduled');
  await M.Settings.updateOne({ workspaceId: ws }, { $set: { pausedProviders: [] } });
  await makeDue(post._id); await M.worker.processDueJobs();
  assert.equal((await reload(post._id)).status, 'published');
});

test('credentials: tokens are stored encrypted, never returned by queries or the public shape', async () => {
  const ws = await workspace(); const c = await sandboxConn(ws);
  const plain = await M.Conn.findById(c._id).lean();
  assert.equal(plain.accessTokenCipher, undefined, 'select:false hides it by default');
  const withTok = await M.Conn.findById(c._id).select('+accessTokenCipher').lean();
  assert.match(withTok.accessTokenCipher, /^v1\./); assert.ok(!withTok.accessTokenCipher.includes('tok'));
  const pub = M.conns.publicConnection(await M.Conn.findById(c._id));
  assert.ok(!JSON.stringify(pub).includes('v1.') && !('accessTokenCipher' in pub));
});

// ── Idempotency-Key middleware over real HTTP ───────────────────────────────
test('Idempotency-Key: replays the stored answer, rejects a changed body, blocks a concurrent duplicate, releases on 5xx', async () => {
  const ws = newId(); let runs = 0; let gate: (() => void) | null = null;
  const app = express(); app.use(express.json());
  app.use((req: any, _res, next) => { req.workspaceId = ws; req.requestId = 'r'; next(); });
  app.post('/act', M.idem.idempotent(false), (_req, res) => { runs++; res.status(201).json({ data: { n: runs } }); });
  app.post('/must', M.idem.idempotent(true), (_req, res) => res.json({ ok: true }));
  app.post('/slow', M.idem.idempotent(false), (_req, res) => { runs++; gate = () => res.json({ done: true }); });
  let flaky = 0; app.post('/flaky', M.idem.idempotent(false), (_req, res) => { flaky++; if (flaky === 1) res.status(500).json({ error: 'boom' }); else res.json({ flaky }); });
  const server = http.createServer(app); await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (path: string, body: any, key?: string) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify(body) });
  try {
    const k = `key-${newId()}`;
    const r1 = await post('/act', { a: 1 }, k); const b1: any = await r1.json();
    const r2 = await post('/act', { a: 1 }, k); const b2: any = await r2.json();
    assert.equal(r1.status, 201); assert.equal(r2.status, 201); assert.deepEqual(b1, b2); assert.equal(runs, 1, 'the handler ran once');
    assert.equal(r2.headers.get('idempotent-replay'), 'true');
    const r3 = await post('/act', { a: 2 }, k); assert.equal(r3.status, 422); assert.equal(((await r3.json()) as any).error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal((await post('/act', { a: 1 })).status, 201, 'no key → just runs'); assert.equal(runs, 2);
    assert.equal((await post('/must', {})).status, 400, 'required key missing'); assert.equal((await post('/must', {}, 'short')).status, 400, 'malformed key');
    assert.equal((await post('/must', {}, `ok-key-${newId()}`)).status, 200);
    const ks = `slow-${newId()}`; const first = post('/slow', {}, ks);
    await new Promise((r) => setTimeout(r, 150));
    const dup = await post('/slow', {}, ks); assert.equal(dup.status, 409); assert.equal(((await dup.json()) as any).error.code, 'ACTION_ALREADY_QUEUED');
    gate!(); assert.equal((await first).status, 200);
    const kf = `flaky-${newId()}`;
    assert.equal((await post('/flaky', {}, kf)).status, 500);
    assert.equal((await post('/flaky', {}, kf)).status, 200, 'a 5xx releases the key so the client can retry');
    // a key is scoped to its route
    const other = await post('/must', {}, k); assert.equal(other.status, 200);
  } finally { server.close(); }
});
