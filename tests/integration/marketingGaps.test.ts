/**
 * Backlog gap closure: safe retry of failed replies, inbox service levels, post_failed automation, segment refresh,
 * a person's data export/erasure, media retention, attempt details, token refresh, AI prompt versions + history retention,
 * and ops metrics. Real MongoDB (Jest integration setup) and the real app for the metrics route.
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app';
import MarketingAiGeneration from '../../src/models/MarketingAiGeneration';
import MarketingAutomationRun from '../../src/models/MarketingAutomationRun';
import MarketingAuditEvent from '../../src/models/MarketingAuditEvent';
import MarketingConnection from '../../src/models/MarketingConnection';
import MarketingConsent from '../../src/models/MarketingConsent';
import MarketingContact from '../../src/models/MarketingContact';
import MarketingConversation from '../../src/models/MarketingConversation';
import MarketingMedia from '../../src/models/MarketingMedia';
import MarketingMessage from '../../src/models/MarketingMessage';
import MarketingPublishingJob from '../../src/models/MarketingPublishingJob';
import MarketingSettings from '../../src/models/MarketingSettings';
import Notification from '../../src/models/Notification';
import { generate } from '../../src/services/marketing/aiService';
import { PROMPT_VERSIONS, AI_TASKS } from '../../src/services/marketing/aiSafety';
import { eraseContact, exportSubjectData, refreshSegment, refreshStaleSegments, recordConsent, saveSegment, upsertContact } from '../../src/services/marketing/audienceService';
import { processRuns, publishAutomation, saveAutomation, testAutomation } from '../../src/services/marketing/automationService';
import { connectionAad, decryptToken } from '../../src/services/marketing/tokenCrypto';
import { upsertDiscovered } from '../../src/services/marketing/connectionService';
import { getAdapter } from '../../src/services/marketing/providers/registry';
import { ProviderHttpError } from '../../src/services/marketing/providers/types';
import { setProviderFetch } from '../../src/services/marketing/providers/http';
import { ingestMessage, inboxStats, retryMessage, sendReply } from '../../src/services/marketing/inboxService';
import { formatLog } from '../../src/services/marketing/log';
import { reapMedia } from '../../src/services/marketing/mediaService';
import { platformMetricsText, workspaceMetrics } from '../../src/services/marketing/opsService';
import { buildSettingsUpdate, getSettings } from '../../src/services/marketing/settingsService';
import { createPost, listAttempts, schedulePost } from '../../src/services/marketing/publishingService';
import { processDueJobs } from '../../src/services/marketing/publishingWorker';
import { purgeAiHistory, purgeOldMessages, tokenSweep } from '../../src/services/marketing/marketingJobs';

Object.assign(process.env, { TOKEN_ENCRYPTION_KEY: 't'.repeat(40), META_APP_ID: 'APP', META_APP_SECRET: 'appsecret', ANTHROPIC_API_KEY: 'sk-test', MARKETING_AI_PROVIDER: 'claude' });
const newId = () => new mongoose.Types.ObjectId().toString();
const ctxFor = (ws: string) => ({ workspaceId: ws, actor: { id: ws, model: 'User' as const, isOwner: true }, requestId: 'req_t' });
const future = (m = 30) => new Date(Date.now() + m * 60_000).toISOString();
const code = (c: string) => (e: any) => e.code === c;
async function sandbox(ws: string) {
  const [c] = await upsertDiscovered(ctxFor(ws), 'sandbox', [{ provider: 'sandbox', providerAccountId: `sbx_${newId()}`, displayName: 'Sbx', accountType: 'channel', accessToken: 'tok', scopes: [], metadata: {} }] as any, null, [true]);
  return c;
}
async function noApproval(ws: string) { await getSettings(ws); await MarketingSettings.updateOne({ workspaceId: ws }, { $set: { 'approval.requireForAll': false } }); }
const failing = (status: number, extra: any = {}) => new ProviderHttpError({ status, message: 'boom', ...extra });

it('reply retry: only a failure the platform certainly did not accept is retryable; the claim is atomic; uncertain failures are refused', async () => {
  const ws = newId(); const ctx = ctxFor(ws); const sb = await sandbox(ws);
  const m = (await ingestMessage(sb, { providerUserId: 'U1', providerMessageId: 'm1', text: 'hi', at: new Date(), name: 'Ananya' }))!; const cid = String(m.conversation._id);
  const ad: any = getAdapter('sandbox'); const original = ad.sendMessage; let sends = 0;
  try {
    ad.sendMessage = async () => { throw failing(429, { retryAfterHeader: '5', code: 4 }); };
    await assert.rejects(sendReply(ctx, cid, { text: 'first try' }), (e: any) => e.code === 'PROVIDER_RATE_LIMITED' || e.code === 'RATE_LIMITED' || /rate|limit|busy/i.test(e.message));
    const failed = (await MarketingMessage.findOne({ conversationId: cid, direction: 'out' }))!;
    assert.equal(failed.status, 'failed'); assert.equal(failed.retryable, true, 'a rate limit never reached the customer');
    ad.sendMessage = async () => { sends++; await new Promise((r) => setTimeout(r, 30)); return { providerMessageId: 'pm_ok' }; };
    const results = await Promise.allSettled([retryMessage(ctx, cid, String(failed._id)), retryMessage(ctx, cid, String(failed._id))]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'two simultaneous retries: exactly one sends');
    assert.equal(sends, 1);
    assert.equal((await MarketingMessage.findById(failed._id))!.status, 'sent');
    await assert.rejects(retryMessage(ctx, cid, String(failed._id)), code('INVALID_STATE'), 'a sent message cannot be retried');
    // a 5xx on a send may have been delivered: not retryable, and explained
    ad.sendMessage = async () => { throw failing(500, { requestSent: true }); };
    await assert.rejects(sendReply(ctx, cid, { text: 'second try' }));
    const uncertain = (await MarketingMessage.find({ conversationId: cid, direction: 'out', status: 'failed' }))[0];
    assert.equal(uncertain.retryable, false);
    await assert.rejects(retryMessage(ctx, cid, String(uncertain._id)), (e: any) => e.code === 'INVALID_STATE' && /may already have reached/.test(e.message));
    await assert.rejects(retryMessage(ctx, cid, newId()), code('RESOURCE_NOT_FOUND')); await assert.rejects(retryMessage(ctxFor(newId()), cid, String(uncertain._id)), code('RESOURCE_NOT_FOUND'));
    // the 24h window still applies to a retry
    ad.sendMessage = async () => { throw failing(429); };
    await assert.rejects(sendReply(ctx, cid, { text: 'third' }));
    const third = (await MarketingMessage.find({ conversationId: cid, retryable: true }))[0];
    await MarketingConversation.updateOne({ _id: cid }, { $set: { lastInboundAt: new Date(Date.now() - 25 * 3_600_000) } });
    await assert.rejects(retryMessage(ctx, cid, String(third._id)), code('MESSAGING_WINDOW_CLOSED'));
  } finally { ad.sendMessage = original; }
});

it('inbox service levels come from stored timestamps; no data is null, never a made-up zero', async () => {
  const ws = newId(); const ctx = ctxFor(ws); const sb = await sandbox(ws);
  const empty = await inboxStats(ws, ctx.actor.id);
  assert.equal(empty.avgFirstResponseMinutes, null); assert.equal(empty.oldestWaitingMinutes, null); assert.equal(empty.awaitingReply, 0); assert.equal(empty.firstResponseSamples, 0);
  const a = (await ingestMessage(sb, { providerUserId: 'U1', providerMessageId: 'a1', text: 'question', at: new Date(), name: 'A' }))!;
  await MarketingConversation.updateOne({ _id: a.conversation._id }, { $set: { lastInboundAt: new Date(Date.now() - 45 * 60_000) } });
  const waiting = await inboxStats(ws, ctx.actor.id);
  assert.equal(waiting.awaitingReply, 1); assert.ok(waiting.oldestWaitingMinutes! >= 44 && waiting.oldestWaitingMinutes! <= 47);
  await sendReply(ctx, String(a.conversation._id), { text: 'answer' });
  await MarketingConversation.collection.updateOne({ _id: a.conversation._id }, { $set: { createdAt: new Date(Date.now() - 20 * 60_000), firstResponseAt: new Date() } }); // createdAt is immutable through Mongoose
  const answered = await inboxStats(ws, ctx.actor.id);
  assert.equal(answered.awaitingReply, 0); assert.equal(answered.firstResponseSamples, 1); assert.ok(answered.avgFirstResponseMinutes! >= 19 && answered.avgFirstResponseMinutes! <= 21);
});

it('a failed publish can trigger a workflow; attempt details are safe; the dead letter shows in metrics', async () => {
  const ws = newId(); const ctx = ctxFor(ws); const sb = await sandbox(ws); await noApproval(ws);
  const graph = { trigger: { type: 'post_failed', connectionId: null, config: {} }, conditions: [], actions: [{ type: 'notify_team', config: { message: 'Post "{{post_title}}" failed to publish' } }] };
  const a = await saveAutomation(ctx, null, { name: 'Tell the team', graph, safeguards: { cooldownSeconds: 0 } });
  await testAutomation(ctx, String(a._id), { text: 'sample' }); await publishAutomation(ctx, String(a._id));
  const ad: any = getAdapter('sandbox'); const original = ad.publish;
  ad.publish = async () => { throw failing(400, { code: 100, message: 'Invalid parameter' }); };
  try {
    const post = await createPost(ctx, { title: 'Spring offer', contentType: 'text', targets: [{ connectionId: String(sb._id), caption: 'a caption that will be refused' }] });
    await schedulePost(ctx, String(post._id), { scheduledAt: future(5) });
    await MarketingPublishingJob.updateMany({ postId: post._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await processDueJobs();
    const job = (await MarketingPublishingJob.findOne({ postId: post._id }))!; assert.equal(job.status, 'dead');
    await processRuns();
    const run = (await MarketingAutomationRun.findOne({ automationId: a._id, dryRun: false }))!;
    assert.equal(run.status, 'succeeded', 'the post_failed workflow ran');
    assert.ok((await Notification.find({ workspaceId: ws })).some((n: any) => /Spring offer/.test(`${n.message} ${n.title}`)), 'the team was notified with the post title');
    const attempts = await listAttempts(ws, String(post._id));
    assert.equal(attempts.length, 1); assert.equal(attempts[0].jobStatus, 'dead'); assert.ok(attempts[0].history.length >= 1); assert.ok(attempts[0].lastError!.code);
    assert.ok(!JSON.stringify(attempts).match(/providerRef|accessToken|cipher/i), 'no provider references or credentials');
    await assert.rejects(listAttempts(newId(), String(post._id)), code('RESOURCE_NOT_FOUND'));
    const m = await workspaceMetrics(ws); assert.equal(m.publishing.deadLettered, 1); assert.equal(m.publishing.oldestDueSeconds, 0);
    assert.match(await platformMetricsText(), /marketing_publish_jobs\{status="dead"\} 1/);
  } finally { ad.publish = original; }
});

it('segments: counts refresh on demand and automatically when stale, and manual segments are left alone', async () => {
  const ws = newId(); const ctx = ctxFor(ws);
  const add = (n: string) => upsertContact(ctx, { name: n, email: `${n}@x.com`, tags: ['vip'] });
  await add('a');
  const filter = { match: 'all', rules: [{ field: 'tags', op: 'has', value: 'vip' }] };
  const auto = await saveSegment(ctx, null, { name: 'VIPs auto', type: 'dynamic', filter, refreshMode: 'auto' });
  const manual = await saveSegment(ctx, null, { name: 'VIPs manual', type: 'dynamic', filter, refreshMode: 'manual' });
  assert.equal(auto.cachedCount, 1); await add('b');
  assert.equal((await refreshSegment(ctx, String(manual._id))).cachedCount, 2, 'manual refresh recounts now');
  await assert.rejects(refreshSegment(ctx, newId()), code('RESOURCE_NOT_FOUND')); await assert.rejects(refreshSegment(ctxFor(newId()), String(auto._id)), code('RESOURCE_NOT_FOUND'));
  assert.equal((await mongoose.model('MarketingSegment').findById(auto._id).lean() as any).cachedCount, 1, 'still the old number');
  assert.equal(await refreshStaleSegments(ws), 0, 'a fresh count is not recounted');
  const { contact: c1 } = await add('picked'); const stat = await saveSegment(ctx, null, { name: 'Chosen', type: 'static', contactIds: [String(c1._id)] });
  const { publicSegment } = await import('../../src/services/marketing/audienceService');
  assert.deepEqual(publicSegment(stat).contactIds, [String(c1._id)], 'a static segment returns its members so it can be edited'); assert.equal((publicSegment(auto) as any).contactIds, undefined);
  await mongoose.model('MarketingSegment').collection.updateMany({ workspaceId: new mongoose.Types.ObjectId(ws) }, { $set: { countedAt: new Date(Date.now() - 3_600_000) } });
  assert.equal(await refreshStaleSegments(ws), 2, 'both auto-refresh segments (the dynamic one and the chosen-people one), but never the manual one');
  assert.equal((await mongoose.model('MarketingSegment').findById(auto._id).lean() as any).cachedCount, 3, 'a, b and the contact added since');
  assert.equal((await mongoose.model('MarketingSegment').findById(manual._id).lean() as any).countedAt.getTime() < Date.now() - 3_000_000, true, 'the manual segment was left alone');
});

it('a person\'s data: export lists everything held; erasure anonymises, keeps ONLY an opt-out record, and leaves no PII in the audit trail', async () => {
  const ws = newId(); const ctx = ctxFor(ws); const sb = await sandbox(ws);
  const mk = async (name: string, email: string, phone: string, status: 'opted_in' | 'opted_out') => {
    const { contact } = await upsertContact(ctx, { name, email, phone, countryIso: 'IN' });
    await recordConsent(ctx, ws, { phoneKey: contact.phoneKey!, status, scope: 'marketing', source: status === 'opted_in' ? 'web_form' : 'inbound_stop', evidenceRef: 'Website form, Oct 2026', contactId: String(contact._id) } as any);
    const m = (await ingestMessage(sb, { providerUserId: `U_${name}`, providerMessageId: `m_${name}`, text: `hello from ${name}`, at: new Date(), name }))!;
    await MarketingConversation.updateOne({ _id: m.conversation._id }, { $set: { contactId: contact._id, 'participant.phoneKey': contact.phoneKey } });
    return { contact, convoId: m.conversation._id };
  };
  const a = await mk('Ananya', 'ananya@example.com', '+919800000001', 'opted_in');
  const b = await mk('Bharat', 'bharat@example.com', '+919800000002', 'opted_out');
  const bystander = await mk('Chitra', 'chitra@example.com', '+919800000003', 'opted_in');
  const exp = await exportSubjectData(ctx, String(a.contact._id));
  assert.equal(exp.contact.email, 'ananya@example.com'); assert.equal(exp.contact.phone, '+919800000001');
  assert.equal(exp.consent.length, 1); assert.equal(exp.consent[0].evidence, 'Website form, Oct 2026');
  assert.equal(exp.conversations.length, 1); assert.equal(exp.conversations[0].messages[0].text, 'hello from Ananya');
  assert.ok(await MarketingAuditEvent.findOne({ workspaceId: ws, action: 'contact.data_exported' }));
  await assert.rejects(exportSubjectData(ctxFor(newId()), String(a.contact._id)), code('RESOURCE_NOT_FOUND'));

  const r1 = await eraseContact(ctx, String(a.contact._id));
  assert.equal(r1.erased, true); assert.equal(r1.suppressionRetained, false); assert.match(r1.retentionNote, /Nothing about this person was retained/);
  const ca: any = await MarketingContact.findById(a.contact._id).lean();
  assert.equal(ca.name, 'Erased contact'); assert.ok(!ca.email && !ca.emailKey && !ca.phoneKey); assert.equal(ca.status, 'archived'); assert.ok(ca.erasedAt);
  assert.equal(await MarketingMessage.countDocuments({ conversationId: a.convoId }), 0); assert.equal(await MarketingConsent.countDocuments({ workspaceId: ws, phoneKey: '919800000001' }), 0);
  const cv: any = await MarketingConversation.findById(a.convoId).lean(); assert.equal(cv.participant.name, 'Erased contact'); assert.ok(!cv.participant.phoneKey); assert.ok(String(cv.providerConversationId).startsWith('erased:'));
  // the freed number can be registered again as a NEW contact — nothing of the old record comes back
  const again = await upsertContact(ctx, { name: 'New owner of the number', phone: '+919800000001' }); assert.notEqual(String(again.contact._id), String(a.contact._id));
  // someone who opted out stays suppressed: the number + the opt-out are retained, nothing else
  const r2 = await eraseContact(ctx, String(b.contact._id));
  assert.equal(r2.suppressionRetained, true); assert.match(r2.retentionNote, /ONLY as an opt-out record/);
  const kept: any = await MarketingConsent.findOne({ workspaceId: ws, phoneKey: '919800000002' }).lean(); assert.equal(kept.status, 'opted_out'); assert.equal(kept.evidenceRef, null); assert.deepEqual(kept.history, []);
  // a bystander is untouched, and the audit trail never carries personal data
  assert.equal((await MarketingContact.findById(bystander.contact._id))!.email, 'chitra@example.com'); assert.equal(await MarketingMessage.countDocuments({ conversationId: bystander.convoId }), 1);
  const audits = JSON.stringify(await MarketingAuditEvent.find({ workspaceId: ws, action: /contact\.(erased|data_exported)/ }).lean());
  assert.ok(!/ananya|bharat|example\.com|9198000000/i.test(audits), 'no PII in audit events');
  await assert.rejects(eraseContact(ctxFor(newId()), String(b.contact._id)), code('RESOURCE_NOT_FOUND'));
});

it('media retention: abandoned uploads and old rejected/deleted records are cleaned; files in use are never touched', async () => {
  const ws = new mongoose.Types.ObjectId(); const day = 86_400_000; const old = (d: number) => new Date(Date.now() - d * day);
  const mk = (status: string, extra: any = {}) => MarketingMedia.create({ workspaceId: ws, storageKey: `k/${newId()}`, bucket: 'b', filename: 'f.jpg', mimeType: 'image/jpeg', sizeBytes: 10, kind: 'image', status, ...extra });
  const pendingOld = await mk('pending'); const pendingNew = await mk('pending'); const rejOld = await mk('rejected'); const rejNew = await mk('rejected'); const delOld = await mk('deleted', { deletedAt: old(31) }); const delNew = await mk('deleted', { deletedAt: old(2) }); const ready = await mk('ready');
  await MarketingMedia.collection.updateOne({ _id: pendingOld._id }, { $set: { createdAt: old(2) } });
  await MarketingMedia.collection.updateOne({ _id: rejOld._id }, { $set: { updatedAt: old(8) } });
  const r = await reapMedia();
  assert.deepEqual(r, { abandoned: 1, purged: 2 });
  assert.equal((await MarketingMedia.findById(pendingOld._id))!.status, 'deleted');
  for (const keep of [pendingNew, rejNew, delNew, ready]) assert.ok(await MarketingMedia.findById(keep._id), 'kept');
  assert.equal(await MarketingMedia.findById(rejOld._id), null); assert.equal(await MarketingMedia.findById(delOld._id), null);
  assert.equal((await MarketingMedia.findById(ready._id))!.status, 'ready');
});

it('token refresh: an expiring Meta/WhatsApp token is extended in place (no warning); a refusal falls back to a single warning', async () => {
  const ws = newId(); const ctx = ctxFor(ws);
  const soon = new Date(Date.now() + 3 * 86_400_000);
  const acct = { provider: 'whatsapp', providerAccountId: `WA_${newId().slice(-6)}`, displayName: 'WA number', accountType: 'phone_number', accessToken: 'OLD_TOKEN', scopes: ['whatsapp_business_messaging'], metadata: {} } as any;
  const [conn] = await upsertDiscovered(ctx, 'whatsapp', [acct], { accessToken: 'OLD_TOKEN', expiresAt: soon, scopes: acct.scopes }, [true]);
  let body: any = { access_token: 'NEW_TOKEN', expires_in: 5_184_000 }; let status = 200; let seen = '';
  setProviderFetch(async (url: string, init: any) => { seen = `${url}|${init.body}`; return { status, ok: status < 400, headers: { get: () => null }, text: async () => JSON.stringify(body) }; });
  try {
    const r1 = await tokenSweep();
    assert.equal(r1.refreshed, 1); assert.equal(r1.warned, 0);
    assert.match(seen, /oauth\/access_token/); assert.match(seen, /fb_exchange_token=OLD_TOKEN/);
    const after: any = await MarketingConnection.findById(conn._id).select('+accessTokenCipher').lean();
    assert.equal(decryptToken(after.accessTokenCipher, connectionAad(after.workspaceId, after.provider, after.providerAccountId)), 'NEW_TOKEN');
    assert.ok(new Date(after.tokenExpiresAt).getTime() > Date.now() + 50 * 86_400_000, 'a fresh ~60 day expiry');
    assert.equal(after.status, 'connected'); assert.equal(await Notification.countDocuments({ workspaceId: ws }), 0);
    // refusal: warn once, never loop
    await MarketingConnection.updateOne({ _id: conn._id }, { $set: { tokenExpiresAt: soon } });
    status = 400; body = { error: { message: 'Session expired', code: 190 } };
    const r2 = await tokenSweep(); assert.deepEqual([r2.refreshed, r2.warned], [0, 1]);
    assert.equal((await tokenSweep()).warned, 0, 'warned only once');
  } finally { setProviderFetch(null); }
});

it('AI: every task has a versioned prompt that is stored with the generation; history is kept per the workspace setting', async () => {
  for (const t of AI_TASKS) assert.match(PROMPT_VERSIONS[t], new RegExp(`^${t}@\\d+$`));
  const ws = newId(); await getSettings(ws);
  setProviderFetch(async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ content: [{ type: 'text', text: 'One\n---\nTwo' }], usage: { input_tokens: 1, output_tokens: 2 } }) }));
  try {
    const out = await generate(ctxFor(ws), { task: 'caption', prompt: 'A launch post' } as any);
    assert.equal(out.promptVersion, 'caption@1');
    const row: any = await MarketingAiGeneration.findOne({ workspaceId: ws }).lean(); assert.equal(row.promptVersion, 'caption@1');
    assert.ok(await MarketingAuditEvent.findOne({ workspaceId: ws, action: 'ai.generated', 'metadata.promptVersion': 'caption@1' }));
  } finally { setProviderFetch(null); }
  const old = (d: number) => new Date(Date.now() - d * 86_400_000);
  const ws7 = newId(); await getSettings(ws7); await MarketingSettings.updateOne({ workspaceId: ws7 }, { $set: { 'ai.historyDays': 7 } });
  const mkGen = (w: string, d: number) => MarketingAiGeneration.collection.insertOne({ workspaceId: new mongoose.Types.ObjectId(w), userId: new mongoose.Types.ObjectId(), taskType: 'caption', provider: 'claude', modelName: 'm', promptChars: 1, promptVersion: 'caption@1', result: 'x', status: 'ok', createdAt: old(d), updatedAt: old(d) });
  await mkGen(ws7, 10); await mkGen(ws7, 3); await mkGen(ws, 40); await mkGen(ws, 10);
  const removed = await purgeAiHistory();
  assert.equal(removed, 2, 'the 10-day-old row (7-day workspace) and the 40-day-old row (30-day default)');
  assert.equal(await MarketingAiGeneration.countDocuments({ workspaceId: ws7 }), 1);
  assert.throws(() => buildSettingsUpdate({ ai: { historyDays: 0 } }), code('VALIDATION_ERROR')); assert.throws(() => buildSettingsUpdate({ ai: { historyDays: 91 } }), code('VALIDATION_ERROR'));
  assert.equal(buildSettingsUpdate({ ai: { historyDays: 90 } })['ai.historyDays'], 90);
});

it('structured logs are one JSON object per event and never carry secrets; the metrics endpoint is off without a token and guarded with one', async () => {
  const line = formatLog('error', 'publish.dead_letter', { jobId: 'j1', note: 'Bearer EAABsecrettoken1234567890abcdef failed', n: 3 }, new Date('2026-11-09T10:00:00Z'));
  const o = JSON.parse(line); assert.deepEqual([o.service, o.event, o.level, o.ts, o.jobId, o.n], ['marketing', 'publish.dead_letter', 'error', '2026-11-09T10:00:00.000Z', 'j1', 3]);
  assert.ok(!/EAABsecret/.test(line), 'secrets are redacted');
  delete process.env.MARKETING_METRICS_TOKEN;
  assert.equal((await request(app).get('/api/v1/marketing/metrics')).status, 404);
  process.env.MARKETING_METRICS_TOKEN = 'scrape-token-123';
  try {
    assert.equal((await request(app).get('/api/v1/marketing/metrics')).status, 401);
    assert.equal((await request(app).get('/api/v1/marketing/metrics').set('Authorization', 'Bearer nope')).status, 401);
    const ok = await request(app).get('/api/v1/marketing/metrics').set('Authorization', 'Bearer scrape-token-123');
    assert.equal(ok.status, 200); assert.match(String(ok.headers['content-type']), /text\/plain/); assert.match(ok.text, /# TYPE marketing_publish_oldest_due_seconds gauge/); assert.match(ok.text, /# TYPE marketing_webhook_events gauge/);
    assert.ok(!/workspace|tenant|@/i.test(ok.text.replace(/# HELP[^\n]*\n/g, '')), 'aggregates only');
  } finally { delete process.env.MARKETING_METRICS_TOKEN; }
});

it('per-channel provider options (YouTube title/privacy, TikTok visibility) are stored and returned so the editor can restore them', async () => {
  const ws = newId(); const ctx = ctxFor(ws); const sb = await sandbox(ws);
  const p = await createPost(ctx, { title: 'opts', contentType: 'text', targets: [{ connectionId: String(sb._id), caption: 'a caption here', providerOptions: { privacy: 'public', title: 'Custom title' } }] });
  const { publicPost } = await import('../../src/services/marketing/publishingService');
  assert.deepEqual((await publicPost(ws, p)).targets[0].providerOptions, { privacy: 'public', title: 'Custom title' });
});

it('retention: messages older than the workspace\'s retention window are deleted (and emptied conversations with them); newer ones and other workspaces are untouched', async () => {
  const day = 86_400_000; const old = (d: number) => new Date(Date.now() - d * day);
  const mk = async (days: number | null) => {
    const ws = newId(); await getSettings(ws); if (days !== null) await MarketingSettings.updateOne({ workspaceId: ws }, { $set: { 'retention.messageDays': days } });
    const sb = await sandbox(ws);
    const conv = async (name: string, lastDays: number, msgDays: number[]) => {
      const m = (await ingestMessage(sb, { providerUserId: `U_${name}`, providerMessageId: `m_${name}_${ws}`, text: `hi ${name}`, at: new Date(), name }))!;
      await MarketingConversation.collection.updateOne({ _id: m.conversation._id }, { $set: { lastMessageAt: old(lastDays) } });
      await MarketingMessage.deleteMany({ conversationId: m.conversation._id });
      await MarketingMessage.collection.insertMany(msgDays.map((d, i) => ({ workspaceId: new mongoose.Types.ObjectId(ws), conversationId: m.conversation._id, connectionId: sb._id, direction: 'in', type: 'text', text: `msg ${i}`, status: 'received', createdAt: old(d), updatedAt: old(d) })));
      return m.conversation._id;
    };
    return { ws, ancient: await conv('ancient', 100, [100, 90]), mixed: await conv('mixed', 5, [100, 5]), fresh: await conv('fresh', 2, [2]) };
  };
  const short = await mk(30); const dflt = await mk(null); const long = await mk(3650);
  const r = await purgeOldMessages();
  assert.deepEqual(r, { messages: 3, conversations: 1 }, 'only the 30-day workspace had anything past its window');
  const counts = async (w: { ws: string; ancient: any; mixed: any; fresh: any }) => ({ ancient: await MarketingMessage.countDocuments({ conversationId: w.ancient }), mixed: await MarketingMessage.countDocuments({ conversationId: w.mixed }), fresh: await MarketingMessage.countDocuments({ conversationId: w.fresh }), convAncient: await MarketingConversation.countDocuments({ _id: w.ancient }), convMixed: await MarketingConversation.countDocuments({ _id: w.mixed }) });
  assert.deepEqual(await counts(short), { ancient: 0, mixed: 1, fresh: 1, convAncient: 0, convMixed: 1 }, '30-day window: old messages go, the emptied old conversation goes, a conversation with a recent message stays');
  assert.deepEqual(await counts(dflt), { ancient: 2, mixed: 2, fresh: 1, convAncient: 1, convMixed: 1 }, 'default 365 days: 100-day-old messages are KEPT');
  assert.deepEqual(await counts(long), { ancient: 2, mixed: 2, fresh: 1, convAncient: 1, convMixed: 1 }, 'a 10-year window keeps everything');
});

it('a conversation shows its first message\'s preview and TIME even though the provider timestamp is older than "now"; only a newer message replaces it', async () => {
  const ws = newId(); const sb = await sandbox(ws);
  const at = (secAgo: number) => new Date(Date.now() - secAgo * 1000);
  const first = (await ingestMessage(sb, { providerUserId: 'U1', providerMessageId: 'a1', text: 'Is the blue set in stock?', at: at(7200), name: 'Ananya' }))!;
  assert.equal(first.conversation.lastMessagePreview, 'Is the blue set in stock?', 'the first message of a new conversation has a preview');
  assert.ok(Math.abs(first.conversation.lastMessageAt.getTime() - at(7200).getTime()) < 5000, 'and its own time, not the moment it was processed');
  const older = (await ingestMessage(sb, { providerUserId: 'U1', providerMessageId: 'a2', text: 'an older message arriving late', at: at(9000), name: 'Ananya' }))!;
  assert.equal(older.conversation.lastMessagePreview, 'Is the blue set in stock?', 'a late-arriving OLDER message does not replace the latest one');
  const newer = (await ingestMessage(sb, { providerUserId: 'U1', providerMessageId: 'a3', text: 'Also, do you ship to Pune?', at: at(60), name: 'Ananya' }))!;
  assert.equal(newer.conversation.lastMessagePreview, 'Also, do you ship to Pune?'); assert.equal(newer.conversation.unreadCount, 3);
  assert.ok(Math.abs(newer.conversation.lastMessageAt.getTime() - at(60).getTime()) < 5000);
});
