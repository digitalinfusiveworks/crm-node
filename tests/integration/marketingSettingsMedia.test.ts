/**
 * Settings, campaigns, media uploads, the job scheduler and the inbox/comment actions — the parts of Marketing that the
 * publishing / engagement / API suites only touch lightly. Real MongoDB (Jest integration setup); S3 is the shared mock.
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { putFakeObject } from '../mocks/s3Service';
import MarketingConnection from '../../src/models/MarketingConnection';
import MarketingSettings from '../../src/models/MarketingSettings';
import MarketingMedia from '../../src/models/MarketingMedia';
import MarketingPost from '../../src/models/MarketingPost';
import MarketingAutomationRun from '../../src/models/MarketingAutomationRun';
import MarketingComment from '../../src/models/MarketingComment';
import Notification from '../../src/models/Notification';
import { buildSettingsUpdate, getSettings, publicSettings, updateSettings } from '../../src/services/marketing/settingsService';
import { buildTrackedLink, deleteCampaign, duplicateCampaign, listCampaigns, loadCampaign, saveCampaign, publicCampaign } from '../../src/services/marketing/campaignService';
import { MEDIA_RULES, completeUpload, deleteMedia, listMedia, loadMedia, matchesMagicBytes, mediaPreviewUrl, publicMedia, requestUpload, validateUploadRequest } from '../../src/services/marketing/mediaService';
import { runMarketingMaintenance, startMarketingJobs, tokenSweep } from '../../src/services/marketing/marketingJobs';
import { upsertDiscovered, tokenState, listConnections } from '../../src/services/marketing/connectionService';
import { addNote, ingestComment, ingestMessage, inboxStats, listComments, moderateComment, replyToComment, updateComment, updateConversation, listConversations, markRead } from '../../src/services/marketing/inboxService';
import { createPost, schedulePost, cancelPost } from '../../src/services/marketing/publishingService';
import { accountSummary, campaignAnalytics, postAnalytics, syncInsights } from '../../src/services/marketing/analyticsService';

Object.assign(process.env, { TOKEN_ENCRYPTION_KEY: 't'.repeat(40) });
const newId = () => new mongoose.Types.ObjectId().toString();
const actor = (id = newId()) => ({ id, model: 'TeamMember' as const, isOwner: false });
const ctxFor = (ws: string, a: any = actor()) => ({ workspaceId: ws, actor: a, requestId: 'req_t' });
const future = (m = 30) => new Date(Date.now() + m * 60_000).toISOString();
async function sandbox(ws: string) {
  const [c] = await upsertDiscovered(ctxFor(ws), 'sandbox', [{ provider: 'sandbox', providerAccountId: `sbx_${newId()}`, displayName: 'Sbx', accountType: 'channel', accessToken: 'tok', scopes: [], metadata: {} }] as any, null, [true]);
  return c;
}
const code = (c: string) => (e: any) => e.code === c;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);

// ── Settings ────────────────────────────────────────────────────────────────
it('settings: created lazily with safe defaults; invalid or unsafe changes are refused; locked safeguards cannot be switched off', async () => {
  const ws = newId();
  const s = await getSettings(ws);
  assert.equal(s.approval.requireForAll, true); assert.equal(s.timezone, 'Asia/Kolkata'); assert.equal(s.version, 1);
  assert.equal((await getSettings(ws))._id.toString(), s._id.toString(), 'one row per workspace');
  const bad = (patch: any, field?: string) => assert.throws(() => buildSettingsUpdate(patch), (e: any) => e.code === 'VALIDATION_ERROR' && (!field || e.details.field === field));
  bad({ timezone: 'Mars/Phobos' }, 'timezone'); bad({ language: 'xx' }, 'language'); bad({ dateFormat: 'weird' }, 'dateFormat');
  bad({ messaging: { respectOptOut: false } }, 'messaging.respectOptOut'); bad({ ai: { requireHumanReview: false } }, 'ai.requireHumanReview');
  bad({ messaging: { maxPromotional: 0 } }); bad({ messaging: { windowDays: 91 } }); bad({ ai: { monthlyLimit: -1 } }); bad({ pausedProviders: ['myspace'] }, 'pausedProviders');
  bad({ retention: { messageDays: 5 } }); bad({}); bad('nope'); bad({ unknownKey: 1 }); bad({ savedReplies: [{ title: '', body: 'x' }] });
  const set = buildSettingsUpdate({ timezone: 'UTC', approval: { requireForAll: false }, notifications: { onPublish: true }, duplicateWarning: false, messaging: { frequencyCapEnabled: false, maxPromotional: 5, windowDays: 30 }, ai: { enabled: false, monthlyLimit: 10, brandVoice: { tone: 'warm', description: 'd', dos: ['a'], donts: ['b'] } }, tracking: { utmSource: 'x', utmMedium: 'y' }, retention: { messageDays: 90 }, automation: { globalPause: true }, pausedProviders: ['facebook', 'facebook'], savedReplies: [{ title: 'Hi', body: 'Hello!' }] });
  assert.equal(set.timezone, 'UTC'); assert.deepEqual(set.pausedProviders, ['facebook']); assert.equal(set['ai.brandVoice.tone'], 'warm'); assert.equal(set['automation.globalPause'], true);
  const u1 = await updateSettings(ws, { timezone: 'UTC', pausedProviders: ['instagram'] }, actor().id, 1);
  assert.equal(u1.version, 2); assert.equal(u1.timezone, 'UTC');
  await assert.rejects(updateSettings(ws, { timezone: 'Asia/Dubai' }, actor().id, 1), code('VERSION_CONFLICT'));
  const u2 = await updateSettings(ws, { savedReplies: [{ title: 'Thanks', body: 'Thank you!' }] }, actor().id);
  const pub = publicSettings(u2); assert.equal(pub.savedReplies[0].title, 'Thanks'); assert.ok(pub.savedReplies[0].id);
  // even if a row were corrupted, the API still reports the locked safeguards as on
  await MarketingSettings.updateOne({ workspaceId: ws }, { $set: { 'messaging.respectOptOut': false, 'ai.requireHumanReview': false } });
  const forced = publicSettings(await getSettings(ws)); assert.equal(forced.messaging.respectOptOut, true); assert.equal(forced.ai.requireHumanReview, true); assert.ok(forced.locked.includes('messaging.respectOptOut'));
});

// ── Campaigns ───────────────────────────────────────────────────────────────
it('campaigns: validated create/update, status transitions, duplicates, delete guard, stats and tracked links', async () => {
  const ws = newId(); const ctx = ctxFor(ws);
  await assert.rejects(saveCampaign(ctx, null, 'nope'), code('VALIDATION_ERROR'));
  await assert.rejects(saveCampaign(ctx, null, { name: 'x', objective: 'fame' }), code('VALIDATION_ERROR'));
  await assert.rejects(saveCampaign(ctx, null, { name: 'x', startDate: '2026-12-10', endDate: '2026-12-01' }), code('VALIDATION_ERROR'));
  await assert.rejects(saveCampaign(ctx, null, { name: 'x', audienceId: newId() }), code('RESOURCE_NOT_FOUND'));
  await assert.rejects(saveCampaign(ctx, null, { name: 'x', timezone: 'Mars/Phobos' }), code('VALIDATION_ERROR'));
  const c = await saveCampaign(ctx, null, { name: 'Diwali Sale', objective: 'conversions', channels: ['instagram'], budget: { amountMinor: 500000, currency: 'inr' }, utm: { source: 'Insta Gram', campaign: 'Diwali Sale' }, tags: ['festive'] });
  assert.equal(c.status, 'draft'); assert.equal(c.budget!.currency, 'INR'); assert.equal(c.utm.source, 'insta_gram');
  await assert.rejects(saveCampaign(ctx, null, { name: 'diwali sale' }), (e: any) => e.code === 11000, 'names are unique per workspace, ignoring case');
  await assert.rejects(saveCampaign(ctx, String(c._id), { name: 'Renamed', version: 99 }), code('VERSION_CONFLICT'));
  await assert.rejects(saveCampaign(ctx, String(c._id), { status: 'completed' }), code('INVALID_STATE'));
  const sched = await saveCampaign(ctx, String(c._id), { status: 'scheduled', version: c.version }); assert.equal(sched.status, 'scheduled'); assert.equal(sched.version, 2);
  await assert.rejects(loadCampaign(newId(), String(c._id)), code('RESOURCE_NOT_FOUND'));
  await assert.rejects(loadCampaign(ws, 'not-an-id'), code('RESOURCE_NOT_FOUND'));
  const d1 = await duplicateCampaign(ctx, String(c._id)); const d2 = await duplicateCampaign(ctx, String(c._id));
  assert.equal(d1.name, 'Diwali Sale (copy)'); assert.equal(d2.name, 'Diwali Sale (copy 2)');
  // a campaign with a post waiting to publish cannot be deleted; archive instead
  const sb = await sandbox(ws);
  const post = await createPost(ctx, { title: 'p', contentType: 'text', campaignId: String(c._id), targets: [{ connectionId: String(sb._id), caption: 'campaign post body' }] });
  await MarketingSettings.updateOne({ workspaceId: ws }, { $set: { 'approval.requireForAll': false } });
  const live = await createPost(ctx, { title: 'live', contentType: 'text', campaignId: String(c._id), targets: [{ connectionId: String(sb._id), caption: 'second campaign body' }] });
  await schedulePost(ctx, String(live._id), { scheduledAt: future() });
  await assert.rejects(deleteCampaign(ctx, String(c._id)), code('INVALID_STATE'));
  await cancelPost(ctx, String(live._id));
  const rows = await listCampaigns(ws, { limit: 10 }); const row = rows.find((r) => r.id === String(c._id))!;
  assert.equal(row.stats.posts, 2); assert.equal(row.stats.published, 0);
  assert.equal((await listCampaigns(ws, { status: 'scheduled', limit: 10 })).length, 1); assert.equal((await listCampaigns(ws, { q: 'copy', limit: 10 })).length, 2);
  await deleteCampaign(ctx, String(c._id)); assert.equal((await listCampaigns(ws, { limit: 10 })).some((r) => r.id === String(c._id)), false);
  assert.ok(publicCampaign(d1).id); void post;
  const link = await buildTrackedLink(ws, { url: 'https://x.com/a?b=1#top', utm: { content: 'Banner One' } });
  assert.match(link.url, /utm_source=social/); assert.match(link.url, /utm_content=banner_one/); assert.match(link.url, /#top$/);
  await assert.rejects(buildTrackedLink(ws, { url: 'ftp://x.com' }), code('VALIDATION_ERROR')); await assert.rejects(buildTrackedLink(ws, { url: 'not a url' }), code('VALIDATION_ERROR'));
  await assert.rejects(buildTrackedLink(ws, { url: 'https://x.com', campaignId: newId() }), code('RESOURCE_NOT_FOUND'));
});

// ── Media ───────────────────────────────────────────────────────────────────
it('media: only safe types and sizes are accepted, contents are checked against the claimed type, and in-use files are protected', async () => {
  assert.ok(MEDIA_RULES['image/jpeg']);
  assert.throws(() => validateUploadRequest('image/svg+xml', 100), (e: any) => e.code === 'MEDIA_VALIDATION_FAILED' && /not supported/.test(e.message));
  assert.throws(() => validateUploadRequest('text/html', 100), code('MEDIA_VALIDATION_FAILED'));
  assert.throws(() => validateUploadRequest('image/jpeg', 0), /empty/); assert.throws(() => validateUploadRequest('image/jpeg', 21 * 1024 * 1024), /20 MB/);
  assert.deepEqual(validateUploadRequest('video/mp4', 1000), { kind: 'video' });
  assert.equal(matchesMagicBytes('image/jpeg', JPEG), true); assert.equal(matchesMagicBytes('image/png', PNG), true); assert.equal(matchesMagicBytes('image/jpeg', PNG), false);
  assert.equal(matchesMagicBytes('image/gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)])), true);
  assert.equal(matchesMagicBytes('image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)])), true);
  assert.equal(matchesMagicBytes('video/mp4', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(8)])), true);
  assert.equal(matchesMagicBytes('image/jpeg', Buffer.alloc(4)), false, 'too short to judge'); assert.equal(matchesMagicBytes('application/x-sh', JPEG), false);

  const ws = newId(); const ctx = ctxFor(ws);
  const up = await requestUpload(ctx, { filename: 'hero.jpg', mimeType: 'image/jpeg', sizeBytes: JPEG.length, altText: 'A hero image' });
  assert.match(up.uploadUrl, /^https:\/\/s3\.test\.local/); assert.equal((await MarketingMedia.findById(up.mediaId))!.status, 'pending');
  await assert.rejects(completeUpload(ctx, up.mediaId), code('MEDIA_VALIDATION_FAILED'), 'the upload never arrived');
  const key = (await MarketingMedia.findById(up.mediaId))!.storageKey;
  putFakeObject(key, JPEG.length, 'image/jpeg', JPEG);
  const ok = await completeUpload(ctx, up.mediaId, { width: 1080, height: 1080 });
  assert.equal(ok.status, 'ready'); assert.equal(ok.width, 1080);
  assert.equal((await completeUpload(ctx, newId()).catch((e) => e)).code, 'RESOURCE_NOT_FOUND');
  // a file renamed to look like a JPEG is rejected and removed
  const bad = await requestUpload(ctx, { filename: 'evil.jpg', mimeType: 'image/jpeg', sizeBytes: 50 });
  putFakeObject((await MarketingMedia.findById(bad.mediaId))!.storageKey, 50, 'image/jpeg', Buffer.from('<?php echo 1; ?>'.padEnd(50, ' ')));
  await assert.rejects(completeUpload(ctx, bad.mediaId), (e: any) => e.code === 'MEDIA_VALIDATION_FAILED' && /contents/.test(e.message));
  assert.equal((await MarketingMedia.findById(bad.mediaId))!.status, 'rejected');
  // declared type differs from what was uploaded
  const mism = await requestUpload(ctx, { filename: 'a.png', mimeType: 'image/png', sizeBytes: JPEG.length });
  putFakeObject((await MarketingMedia.findById(mism.mediaId))!.storageKey, JPEG.length, 'image/jpeg', JPEG);
  await assert.rejects(completeUpload(ctx, mism.mediaId), /does not match/);
  const listed = await listMedia(ws, { kind: 'image', limit: 10 }); assert.equal(listed.length, 1, 'by default only usable files');
  await requestUpload(ctx, { filename: 'later.png', mimeType: 'image/png', sizeBytes: 10 }); // an upload that has not been completed yet
  const everything = await listMedia(ws, { limit: 10, status: 'all' });
  assert.deepEqual(everything.map((m) => m.status).sort(), ['pending', 'ready', 'rejected', 'rejected'], 'status=all also shows what failed or is unfinished, so nothing is silently missing');
  const rej = publicMedia(everything.find((m) => m.status === 'rejected')!); assert.match(rej.rejectReason!, /\S/); assert.equal(publicMedia(everything.find((m) => m.status === 'ready')!).rejectReason, null);
  assert.equal((await listMedia(newId(), { limit: 10, status: 'all' })).length, 0, 'another workspace sees none of it');
  const pub = publicMedia(listed[0], await mediaPreviewUrl(listed[0])); assert.equal(pub.altText, 'A hero image'); assert.match(pub.url!, /X-Amz-Signature=get/);
  assert.equal((await loadMedia(ws, [String(ok._id)])).length, 1); assert.deepEqual(await loadMedia(ws, []), []);
  await assert.rejects(loadMedia(ws, [newId()]), code('MEDIA_VALIDATION_FAILED')); await assert.rejects(loadMedia(newId(), [String(ok._id)]), code('MEDIA_VALIDATION_FAILED'));
  // a file used by a post that is waiting to publish cannot be deleted
  const sb = await sandbox(ws); await MarketingSettings.updateOne({ workspaceId: ws }, { $set: { 'approval.requireForAll': false } }, { upsert: true });
  await getSettings(ws); await MarketingSettings.updateOne({ workspaceId: ws }, { $set: { 'approval.requireForAll': false } });
  const post = await createPost(ctx, { title: 'with media', contentType: 'image', targets: [{ connectionId: String(sb._id), caption: 'has a picture', mediaIds: [String(ok._id)] }] });
  await schedulePost(ctx, String(post._id), { scheduledAt: future() });
  await assert.rejects(deleteMedia(ctx, String(ok._id)), code('INVALID_STATE'));
  await cancelPost(ctx, String(post._id));
  await deleteMedia(ctx, String(ok._id)); assert.equal((await MarketingMedia.findById(ok._id))!.status, 'deleted');
  await assert.rejects(deleteMedia(ctx, String(ok._id)), code('RESOURCE_NOT_FOUND'));
  void PNG;
});

// ── Scheduler & credentials lifecycle ───────────────────────────────────────
it('job scheduler: expired tokens become "needs reconnecting", expiring ones are flagged once, the switch turns the workers off', async () => {
  const ws = newId();
  const mk = (over: any) => MarketingConnection.create({ workspaceId: ws, provider: 'facebook', oauthFamily: 'meta', providerAccountId: `P${newId().slice(-6)}`, displayName: 'Page', accountType: 'page', scopes: [], status: 'connected', metadata: {}, ...over });
  const expired = await mk({ tokenExpiresAt: new Date(Date.now() - 1000) });
  const soon = await mk({ tokenExpiresAt: new Date(Date.now() + 3 * 86_400_000) });
  const fine = await mk({ tokenExpiresAt: new Date(Date.now() + 40 * 86_400_000) });
  const r1 = await tokenSweep(); assert.deepEqual(r1, { expired: 1, warned: 1, refreshed: 0 });
  assert.equal((await MarketingConnection.findById(expired._id))!.status, 'needs_reauth');
  assert.equal((await MarketingConnection.findById(soon._id))!.status, 'connected'); assert.equal((await MarketingConnection.findById(fine._id))!.status, 'connected');
  assert.equal(await Notification.countDocuments({ workspaceId: ws }), 1);
  assert.deepEqual(await tokenSweep(), { expired: 0, warned: 0, refreshed: 0 }, 'the same warning is not repeated');
  assert.equal(tokenState(null), 'none'); assert.equal(tokenState(new Date(Date.now() - 1)), 'expired'); assert.equal(tokenState(new Date(Date.now() + 86_400_000)), 'expiring'); assert.equal(tokenState(new Date(Date.now() + 30 * 86_400_000)), 'ok');
  // old dry runs are tidied; real runs are left alone
  const old = new Date(Date.now() - 10 * 86_400_000);
  await MarketingAutomationRun.collection.insertMany([{ workspaceId: new mongoose.Types.ObjectId(ws), automationId: new mongoose.Types.ObjectId(), automationVersion: 1, triggerEventKey: 'a', status: 'dry_run', dryRun: true, steps: [], context: {}, createdAt: old }, { workspaceId: new mongoose.Types.ObjectId(ws), automationId: new mongoose.Types.ObjectId(), automationVersion: 1, triggerEventKey: 'b', status: 'succeeded', dryRun: false, steps: [], context: {}, createdAt: old }]);
  await runMarketingMaintenance(); assert.equal(await MarketingAutomationRun.countDocuments({ workspaceId: ws }), 1);
  const spy = jest.spyOn(global, 'setInterval'); process.env.MARKETING_JOBS_DISABLED = 'true';
  try { startMarketingJobs(); assert.equal(spy.mock.calls.length, 0, 'no timers when switched off'); } finally { delete process.env.MARKETING_JOBS_DISABLED; spy.mockRestore(); }
  assert.equal((await listConnections(ws)).length, 3);
});

// ── Inbox & comment actions ─────────────────────────────────────────────────
it('inbox & comments: notes stay internal, comment replies/hide/triage work through the connection, stats and filters add up', async () => {
  const ws = newId(); const ctx = ctxFor(ws); const sb = await sandbox(ws);
  const m = (await ingestMessage(sb, { providerUserId: 'U1', providerMessageId: 'm1', text: 'hello there', at: new Date(), name: 'Ananya Rao' }))!;
  const cid = String(m.conversation._id);
  const note = await addNote(ctx, cid, 'Called back, interested in the annual plan', 'Mia'); assert.equal(note.authorName, 'Mia');
  await assert.rejects(addNote(ctx, cid, '   ', 'Mia'), code('VALIDATION_ERROR'));
  await assert.rejects(updateConversation(ctx, cid, {}), code('VALIDATION_ERROR'));
  await assert.rejects(updateConversation(ctx, cid, { status: 'archived' }), code('VALIDATION_ERROR'));
  assert.equal((await updateConversation(ctx, cid, { status: 'pending', labels: ['vip', 'annual'] })).status, 'pending');
  assert.equal((await inboxStats(ws, ctx.actor.id)).unread, 1); await markRead(ws, cid); assert.equal((await inboxStats(ws, ctx.actor.id)).unread, 0);
  assert.equal((await listConversations(ws, ctx.actor.id, { q: 'ananya', limit: 10 })).items.length, 1);
  assert.equal((await listConversations(ws, ctx.actor.id, { q: 'zzz', limit: 10 })).items.length, 0);
  assert.equal((await listConversations(ws, ctx.actor.id, { assignee: 'unassigned', status: 'pending', limit: 10 })).items.length, 1);
  assert.equal((await listConversations(ws, ctx.actor.id, { assignee: 'me', limit: 10 })).items.length, 0);
  assert.equal((await listConversations(ws, ctx.actor.id, { unread: true, limit: 10 })).items.length, 0);

  const cm = (await ingestComment(sb, { providerCommentId: 'c1', providerPostId: 'p1', authorId: 'U9', authorName: 'Ravi', text: 'Is this available in blue?', at: new Date() }))!;
  assert.equal(await ingestComment(sb, { providerCommentId: 'c1', providerPostId: 'p1', authorId: 'U9', authorName: 'Ravi', text: 'dup', at: new Date() }), null, 'a re-delivered comment is stored once');
  const id = String(cm._id);
  const replied = await replyToComment(ctx, id, 'Yes — in blue and green!'); assert.equal(replied.status, 'replied'); assert.equal(replied.replies[0].status, 'sent');
  await assert.rejects(replyToComment(ctx, id, ''), code('VALIDATION_ERROR'));
  assert.equal((await moderateComment(ctx, id, 'hide')).moderation, 'hidden'); assert.equal((await moderateComment(ctx, id, 'unhide')).moderation, 'visible');
  await assert.rejects(moderateComment(ctx, id, 'delete'), code('VALIDATION_ERROR'));
  const upd = await updateComment(ctx, id, { status: 'resolved', tags: ['sizing', 'sizing'], sentiment: 'positive' }); assert.equal(upd.status, 'resolved'); assert.deepEqual(upd.tags, ['sizing']); assert.equal(upd.sentiment, 'positive');
  await assert.rejects(updateComment(ctx, id, {}), code('VALIDATION_ERROR')); await assert.rejects(updateComment(ctx, id, { sentiment: 'angry' }), code('VALIDATION_ERROR'));
  await assert.rejects(updateComment(ctx, id, { assigneeId: newId() }), code('VALIDATION_ERROR'), 'only people in this workspace can be assigned');
  await assert.rejects(replyToComment(ctx, newId(), 'x'), code('RESOURCE_NOT_FOUND')); await assert.rejects(replyToComment(ctxFor(newId()), id, 'x'), code('RESOURCE_NOT_FOUND'));
  assert.equal((await listComments(ws, { status: 'resolved', limit: 10 }, ctx.actor.id)).items.length, 1);
  assert.equal((await listComments(ws, { q: 'blue', limit: 10 }, ctx.actor.id)).items.length, 1); assert.equal((await listComments(ws, { status: 'open', limit: 10 }, ctx.actor.id)).items.length, 0);
  assert.equal((await inboxStats(ws, ctx.actor.id)).openComments, 0); assert.equal(await MarketingComment.countDocuments({ workspaceId: ws }), 1);
});

// ── Analytics helpers ───────────────────────────────────────────────────────
it('analytics: account summary, post and campaign analytics, and insight sync skip accounts that cannot provide insights', async () => {
  const ws = newId(); const ctx = ctxFor(ws); const sb = await sandbox(ws);
  const range = { from: new Date(Date.now() - 7 * 86_400_000), to: new Date(Date.now() + 1000) };
  const acc = await accountSummary(ws, range); assert.equal(acc.accounts.length, 1); assert.match(acc.accounts[0].warning!, /Sandbox/); assert.match(acc.note, /never added together/);
  const camp = await saveCampaign(ctx, null, { name: 'C1' });
  const ca = await campaignAnalytics(ws, String(camp._id)); assert.deepEqual(ca.posts, {}); assert.match(ca.attributionNote, /deterministic/);
  const post = await createPost(ctx, { title: 'P', contentType: 'text', targets: [{ connectionId: String(sb._id), caption: 'a post caption' }] });
  const pa = await postAnalytics(ws, String(post._id)); assert.equal(pa!.targets[0].metrics, null); assert.match(pa!.targets[0].metricsNote, /not synced/);
  assert.equal(await postAnalytics(ws, newId()), null); assert.equal(await postAnalytics(newId(), String(post._id)), null);
  const r = await syncInsights(); assert.equal(r.synced, 0); // sandbox accounts never claim insights
  assert.equal((await MarketingPost.countDocuments({ workspaceId: ws })), 1);
});
