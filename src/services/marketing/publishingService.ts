import mongoose from 'mongoose';
import MarketingCampaign from '../../models/MarketingCampaign';
import MarketingConnection, { IMarketingConnection } from '../../models/MarketingConnection';
import MarketingPost, { IMarketingPost, IPostHistoryEntry, IPostTarget } from '../../models/MarketingPost';
import MarketingPublishingJob from '../../models/MarketingPublishingJob';
import {
  CONTENT_TYPES, ContentType, ERROR_CODES, LIMITS, MarketingErrorCode, POST_STATUSES, PostStatus, PROVIDERS, Provider,
} from '../../config/marketing';
import { AuditCtx, recordAudit } from './auditService';
import { loadMedia, toMediaLike } from './mediaService';
import { fail, notFound } from './errors';
import {
  EDITABLE_STATUSES, ScheduleInput, ValidationIssue, assertTransition, composeCaption, derivePostStatus, editImpact, hasErrors, isCancellable,
  isEditable, publishIdempotencyKey, resolveSchedule, validateTarget, assertTimezone,
} from './postRules';
import { effectiveCapabilities } from './providers/registry';
import { getSettings } from './settingsService';
import { arr, body, isObject, oneOf, optObjectId, str, strArr, bool } from './validate';

/**
 * Post lifecycle. Every rule (state machine, per-channel limits, scheduling) lives in
 * postRules.ts; this file loads state, applies the rules and persists — it never decides
 * policy itself. The worker half is publishingWorker.ts.
 */
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const hist = (action: string, ctx: AuditCtx | null, extra: Partial<IPostHistoryEntry> = {}): IPostHistoryEntry =>
  ({ at: new Date(), action, actorId: ctx?.actor ? (oid(ctx.actor.id) as any) : null, actorModel: ctx?.actor ? ctx.actor.model : 'System', ...extra });

type Id = mongoose.Types.ObjectId | string;
/** A target subdocument as a plain object (Mongoose subdocs carry toObject; our interface doesn't say so). */
const plain = (t: IPostTarget): Record<string, any> => ((t as any).toObject ? (t as any).toObject() : { ...t });

async function pushHistory(postId: Id, entry: IPostHistoryEntry): Promise<void> {
  await MarketingPost.updateOne({ _id: postId }, { $push: { history: { $each: [entry], $slice: -LIMITS.MAX_HISTORY_ENTRIES } } });
}

export async function loadPost(workspaceId: string, id: string): Promise<IMarketingPost> {
  if (!mongoose.isValidObjectId(id)) return notFound('Post');
  const p = await MarketingPost.findOne({ _id: id, workspaceId, isDeleted: false });
  return p ?? notFound('Post');
}

// ── Input parsing ───────────────────────────────────────────────────────────
export interface TargetPatch { connectionId: string; caption: string; hashtags: string[]; mediaIds: string[]; altTexts: string[]; providerOptions: Record<string, any> }

export function parseTargets(raw: unknown): TargetPatch[] {
  const list = arr<any>(raw, 'targets', { max: LIMITS.MAX_TARGETS_PER_POST });
  const seen = new Set<string>();
  return list.map((t, i) => {
    if (!isObject(t)) return fail('VALIDATION_ERROR', `targets[${i}] is invalid.`, { field: `targets[${i}]` });
    const connectionId = str(t.connectionId, `targets[${i}].connectionId`);
    if (!mongoose.isValidObjectId(connectionId)) fail('VALIDATION_ERROR', `targets[${i}].connectionId is not a valid id.`, { field: `targets[${i}].connectionId` });
    if (seen.has(connectionId)) fail('VALIDATION_ERROR', 'Each account can only be selected once per post.', { field: `targets[${i}].connectionId` });
    seen.add(connectionId);
    return {
      connectionId,
      caption: str(t.caption ?? '', `targets[${i}].caption`, { required: false, max: 70_000, trim: false }),
      hashtags: strArr(t.hashtags ?? [], `targets[${i}].hashtags`, { max: 60, itemMax: 100 }).map((h) => h.replace(/^#+/, '').replace(/\s+/g, '')).filter(Boolean),
      mediaIds: strArr(t.mediaIds ?? [], `targets[${i}].mediaIds`, { max: LIMITS.MAX_MEDIA_PER_TARGET + 5, itemMax: 24 }),
      altTexts: strArr(t.altTexts ?? [], `targets[${i}].altTexts`, { max: 20, itemMax: 1000 }),
      providerOptions: isObject(t.providerOptions) ? JSON.parse(JSON.stringify(t.providerOptions).slice(0, 4000)) : {},
    };
  });
}

export function parseUtm(raw: unknown) {
  if (!isObject(raw)) return undefined;
  const u: Record<string, any> = { enabled: bool(raw.enabled ?? false, 'utm.enabled', false) };
  for (const k of ['source', 'medium', 'campaign', 'content', 'term']) if (raw[k] !== undefined) u[k] = str(raw[k], `utm.${k}`, { required: false, max: 100 });
  return u;
}

async function assertTargetsAllowed(workspaceId: string, targets: TargetPatch[]): Promise<Map<string, IMarketingConnection>> {
  const conns = await MarketingConnection.find({ workspaceId, _id: { $in: targets.map((t) => t.connectionId) } });
  const byId = new Map(conns.map((c) => [String(c._id), c]));
  for (const t of targets) {
    const c = byId.get(t.connectionId);
    // Same message for "doesn't exist" and "belongs to another workspace": never confirm another tenant's ids.
    if (!c || c.status === 'disconnected') fail('RESOURCE_NOT_FOUND', 'One of the selected accounts is not connected.', { connectionId: t.connectionId });
  }
  return byId;
}

// ── Create / update ─────────────────────────────────────────────────────────
export async function createPost(ctx: AuditCtx, raw: unknown): Promise<IMarketingPost> {
  const b = body({ body: raw });
  const settings = await getSettings(ctx.workspaceId);
  const targets = parseTargets(b.targets);
  const connById = await assertTargetsAllowed(ctx.workspaceId, targets);
  const campaignId = optObjectId(b.campaignId, 'campaignId');
  if (campaignId && !(await MarketingCampaign.exists({ _id: campaignId, workspaceId: ctx.workspaceId, isDeleted: false }))) fail('RESOURCE_NOT_FOUND', 'Campaign not found.');
  const timezone = b.timezone ? assertTimezone(str(b.timezone, 'timezone', { max: 64 })) : settings.timezone;
  const post = await MarketingPost.create({
    workspaceId: ctx.workspaceId, title: str(b.title, 'title', { max: 200 }), contentType: oneOf(b.contentType, CONTENT_TYPES, 'contentType', 'image'),
    campaignId, createdBy: ctx.actor!.id, createdByModel: ctx.actor!.model, ownerId: optObjectId(b.ownerId, 'ownerId'), ownerModel: b.ownerId ? 'TeamMember' : null,
    status: 'draft', timezone, scheduledAt: b.scheduledAt ? new Date(b.scheduledAt) : null,
    targets: targets.map((t) => ({ ...t, mediaIds: t.mediaIds.map(oid), connectionId: oid(t.connectionId), provider: connById.get(t.connectionId)!.provider, status: 'pending' })),
    approval: { required: settings.approval.requireForAll }, utm: parseUtm(b.utm) ?? { enabled: false }, aiAssisted: !!b.aiAssisted,
    history: [hist('created', ctx, { to: 'draft' })],
  } as any);
  await recordAudit(ctx, 'post.created', 'post', post._id, { title: post.title, channels: post.targets.map((t) => t.provider) });
  return post;
}

export async function duplicatePost(ctx: AuditCtx, id: string): Promise<IMarketingPost> {
  const src = await loadPost(ctx.workspaceId, id);
  const settings = await getSettings(ctx.workspaceId);
  const copy = await MarketingPost.create({
    workspaceId: ctx.workspaceId, title: `${src.title} (copy)`.slice(0, 200), contentType: src.contentType, campaignId: src.campaignId, createdBy: ctx.actor!.id, createdByModel: ctx.actor!.model,
    status: 'draft', timezone: src.timezone, scheduledAt: null, approval: { required: settings.approval.requireForAll }, utm: src.utm, aiAssisted: src.aiAssisted,
    targets: src.targets.map((t) => ({ connectionId: t.connectionId, provider: t.provider, caption: t.caption, hashtags: t.hashtags, mediaIds: t.mediaIds, altTexts: t.altTexts, providerOptions: t.providerOptions, status: 'pending' })),
    history: [hist('duplicated', ctx, { to: 'draft', note: `from ${src._id}` })],
  });
  await recordAudit(ctx, 'post.duplicated', 'post', copy._id, { from: String(src._id) });
  return copy;
}

/** The whole post is checked against its channels' REAL, current capabilities — not what the UI thinks. */
export async function validatePost(workspaceId: string, post: IMarketingPost): Promise<{ valid: boolean; issues: ValidationIssue[] }> {
  const settings = await getSettings(workspaceId);
  const conns = await MarketingConnection.find({ workspaceId, _id: { $in: post.targets.map((t) => t.connectionId) } });
  const byId = new Map(conns.map((c) => [String(c._id), c]));
  const issues: ValidationIssue[] = [];
  if (!post.targets.length) issues.push({ targetIndex: null, field: 'targets', code: 'VALIDATION_ERROR', message: 'Choose at least one channel to publish to.', severity: 'error' });
  for (let i = 0; i < post.targets.length; i++) {
    const t = post.targets[i];
    const c = byId.get(String(t.connectionId));
    if (!c) { issues.push({ targetIndex: i, field: 'connection', code: 'RESOURCE_NOT_FOUND', message: 'This account is no longer connected.', severity: 'error' }); continue; }
    let media: ReturnType<typeof toMediaLike>[] = [];
    try { media = (await loadMedia(workspaceId, t.mediaIds)).map(toMediaLike); }
    catch (e: any) { issues.push({ targetIndex: i, field: 'media', code: 'MEDIA_VALIDATION_FAILED', message: e.message, severity: 'error' }); continue; }
    issues.push(...validateTarget(post.contentType, {
      provider: c.provider, caption: t.caption, hashtags: t.hashtags, media, connectionStatus: c.status, connectionName: c.displayName,
      capabilities: effectiveCapabilities({ provider: c.provider, scopes: c.scopes, status: c.status }, { pausedProviders: settings.pausedProviders }),
    }, i));
    if (settings.duplicateWarning && t.caption.trim().length > 20) {
      const dup = await MarketingPost.exists({ workspaceId, _id: { $ne: post._id }, isDeleted: false, status: { $in: ['scheduled', 'published', 'publishing'] }, 'targets.connectionId': t.connectionId, 'targets.caption': t.caption, updatedAt: { $gte: new Date(Date.now() - 30 * 86_400_000) } });
      if (dup) issues.push({ targetIndex: i, field: 'caption', code: 'DUPLICATE_CONTENT', message: `${c.displayName}: very similar content was scheduled or published recently.`, severity: 'warning' });
    }
  }
  return { valid: !hasErrors(issues), issues };
}

function throwIssues(issues: ValidationIssue[]): never {
  const first = issues.find((i) => i.severity === 'error')!;
  const code = (ERROR_CODES as readonly string[]).includes(first.code) ? (first.code as MarketingErrorCode) : 'VALIDATION_ERROR';
  return fail(code, first.message, { issues });
}

async function cancelQueuedJobs(postId: Id, workspaceId: string, only?: Id[]): Promise<void> {
  const running = await MarketingPublishingJob.countDocuments({ workspaceId, postId, status: 'running', ...(only ? { targetId: { $in: only } } : {}) });
  if (running) fail('INVALID_STATE', 'This post is being published right now, so it cannot be changed. Try again in a moment.');
  await MarketingPublishingJob.updateMany({ workspaceId, postId, status: 'queued', ...(only ? { targetId: { $in: only } } : {}) }, { $set: { status: 'cancelled', cancelledAt: new Date() } });
}

export async function updatePost(ctx: AuditCtx, id: string, raw: unknown, expectedVersion: number | undefined, opts: { allowEditRunning?: boolean } = {}): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, id);
  const b = body({ body: raw });
  if (post.status === 'published') return fail('POST_ALREADY_PUBLISHED', 'This post is already published and can no longer be changed.');
  if (!isEditable(post.status)) return fail('INVALID_STATE', `A post that is "${post.status.replace('_', ' ')}" cannot be edited.`, { status: post.status });
  const ver = expectedVersion ?? (typeof b.version === 'number' ? b.version : undefined);
  if (ver !== undefined && ver !== post.version) return fail('VERSION_CONFLICT', 'Someone else changed this post. Reload to see their changes.', { currentVersion: post.version });

  const set: Record<string, any> = {};
  const changed: string[] = [];
  if (b.title !== undefined) { set.title = str(b.title, 'title', { max: 200 }); changed.push('title'); }
  if (b.contentType !== undefined) { set.contentType = oneOf(b.contentType, CONTENT_TYPES, 'contentType'); changed.push('contentType'); }
  if (b.campaignId !== undefined) {
    const cid = optObjectId(b.campaignId, 'campaignId');
    if (cid && !(await MarketingCampaign.exists({ _id: cid, workspaceId: ctx.workspaceId, isDeleted: false }))) fail('RESOURCE_NOT_FOUND', 'Campaign not found.');
    set.campaignId = cid; changed.push('campaignId');
  }
  if (b.ownerId !== undefined) { set.ownerId = optObjectId(b.ownerId, 'ownerId'); set.ownerModel = set.ownerId ? 'TeamMember' : null; changed.push('ownerId'); }
  if (b.utm !== undefined) { set.utm = parseUtm(b.utm) ?? { enabled: false }; changed.push('utm'); }
  if (b.timezone !== undefined) { set.timezone = assertTimezone(str(b.timezone, 'timezone', { max: 64 })); changed.push('timezone'); }
  if (b.targets !== undefined) {
    const targets = parseTargets(b.targets);
    const byId = await assertTargetsAllowed(ctx.workspaceId, targets);
    const existing = new Map(post.targets.map((t) => [String(t.connectionId), t]));
    // What is already live on a platform is history, not a draft: it can be neither changed nor dropped.
    for (const t of post.targets.filter((x) => x.status === 'published')) {
      const incoming = targets.find((x) => x.connectionId === String(t.connectionId));
      if (!incoming || composeCaption(incoming.caption, incoming.hashtags) !== composeCaption(t.caption, t.hashtags) || incoming.mediaIds.join() !== t.mediaIds.map(String).join()) {
        fail('POST_ALREADY_PUBLISHED', `The ${t.provider} post is already published and cannot be changed here. Only channels that have not published yet can be edited.`, { connectionId: String(t.connectionId) });
      }
    }
    // Keep the _id of a channel that stays, so history and jobs keep pointing at it; keep a published channel exactly as it is.
    set.targets = targets.map((t) => {
      const keep = existing.get(t.connectionId);
      if (keep?.status === 'published') return plain(keep);
      return { ...(keep ? { _id: keep._id, jobId: null } : {}), ...t, connectionId: oid(t.connectionId), mediaIds: t.mediaIds.map(oid), provider: byId.get(t.connectionId)!.provider, status: 'pending' };
    });
    changed.push('targets');
  }
  if (b.aiAssisted === true) set.aiAssisted = true;

  let impact = editImpact(changed);
  let newSchedule: { scheduledAt: Date; timezone: string } | null = null;
  if (b.scheduledAt !== undefined || b.local !== undefined) {
    if (post.status === 'scheduled') {
      newSchedule = resolveSchedule({ scheduledAt: b.scheduledAt, local: b.local, timezone: set.timezone ?? post.timezone });
      set.scheduledAt = newSchedule.scheduledAt; set.timezone = newSchedule.timezone;
    } else {
      set.scheduledAt = b.scheduledAt ? new Date(b.scheduledAt) : null; // a draft's time is just a plan
    }
    changed.push('scheduledAt');
    impact = editImpact(changed);
  }
  if (!Object.keys(set).length) return fail('VALIDATION_ERROR', 'Nothing to update.');

  const wasQueued = ['pending_approval', 'approved', 'scheduled'].includes(post.status);
  let nextStatus: PostStatus = post.status;
  const historyEntries: IPostHistoryEntry[] = [hist('edited', ctx, { note: changed.join(', ') })];

  if (impact === 'content' && wasQueued) {
    // Approval was for the OLD content. Pull the post back to a draft, cancel its jobs, and make it be approved again.
    await cancelQueuedJobs(post._id, ctx.workspaceId);
    nextStatus = 'draft';
    set['approval.requestedAt'] = null; set['approval.requestedBy'] = null; set['approval.approvedBy'] = null; set['approval.approvedAt'] = null;
    if (!set.targets) set.targets = post.targets.map((t) => ({ ...plain(t), status: 'pending', jobId: null }));
    historyEntries.push(hist('approval_reset', ctx, { from: post.status, to: 'draft', note: 'Content changed after approval.' }));
  } else if (post.status === 'failed' && impact === 'content') {
    nextStatus = 'draft';
  }
  if (nextStatus !== post.status) set.status = nextStatus;

  const upd = await MarketingPost.updateOne({ _id: post._id, workspaceId: ctx.workspaceId, version: post.version }, { $set: set, $inc: { version: 1 }, $push: { history: { $each: historyEntries, $slice: -LIMITS.MAX_HISTORY_ENTRIES } } });
  if (!upd.matchedCount) return fail('VERSION_CONFLICT', 'Someone else changed this post. Reload to see their changes.');

  if (newSchedule && impact === 'schedule_only' && post.status === 'scheduled') await rescheduleJobs(ctx, post._id as any, newSchedule.scheduledAt);
  await recordAudit(ctx, newSchedule ? 'post.rescheduled' : 'post.updated', 'post', post._id, { changed, to: newSchedule?.scheduledAt });
  return loadPost(ctx.workspaceId, id);
}

// ── Approval ────────────────────────────────────────────────────────────────
export async function requestApproval(ctx: AuditCtx, id: string): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, id);
  assertTransition(post.status, 'pending_approval');
  const v = await validatePost(ctx.workspaceId, post);
  if (!v.valid) throwIssues(v.issues);
  await MarketingPost.updateOne({ _id: post._id }, { $set: { status: 'pending_approval', 'approval.requestedAt': new Date(), 'approval.requestedBy': ctx.actor!.id, 'approval.rejectedReason': null }, $inc: { version: 1 }, $push: { history: { $each: [hist('approval_requested', ctx, { from: post.status, to: 'pending_approval' })], $slice: -LIMITS.MAX_HISTORY_ENTRIES } } });
  await recordAudit(ctx, 'post.approval_requested', 'post', post._id);
  return loadPost(ctx.workspaceId, id);
}

export async function approvePost(ctx: AuditCtx, id: string, opts: { canSelfApprove: boolean }): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, id);
  if (post.status !== 'pending_approval') return fail('INVALID_STATE', 'Only a post that is waiting for approval can be approved.', { status: post.status });
  const requester = post.approval.requestedBy ? String(post.approval.requestedBy) : String(post.createdBy);
  if (requester === ctx.actor!.id && !opts.canSelfApprove) return fail('FORBIDDEN', 'A different person has to approve this post.');
  const upd = await MarketingPost.updateOne({ _id: post._id, status: 'pending_approval' }, { $set: { status: 'approved', 'approval.approvedBy': ctx.actor!.id, 'approval.approvedAt': new Date() }, $inc: { version: 1 }, $push: { history: { $each: [hist('approved', ctx, { from: 'pending_approval', to: 'approved' })], $slice: -LIMITS.MAX_HISTORY_ENTRIES } } });
  if (!upd.matchedCount) return fail('INVALID_STATE', 'This post is no longer waiting for approval.');
  await recordAudit(ctx, 'post.approved', 'post', post._id);
  return loadPost(ctx.workspaceId, id);
}

export async function rejectPost(ctx: AuditCtx, id: string, reason: unknown): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, id);
  if (post.status !== 'pending_approval') return fail('INVALID_STATE', 'Only a post that is waiting for approval can be sent back.', { status: post.status });
  const why = str(reason, 'reason', { max: 500 });
  await MarketingPost.updateOne({ _id: post._id, status: 'pending_approval' }, { $set: { status: 'draft', 'approval.rejectedReason': why, 'approval.requestedAt': null, 'approval.requestedBy': null }, $inc: { version: 1 }, $push: { history: { $each: [hist('rejected', ctx, { from: 'pending_approval', to: 'draft', note: why })], $slice: -LIMITS.MAX_HISTORY_ENTRIES } } });
  await recordAudit(ctx, 'post.rejected', 'post', post._id, { reason: why });
  return loadPost(ctx.workspaceId, id);
}

// ── Scheduling & publishing ─────────────────────────────────────────────────
async function enqueueTargets(ctx: AuditCtx, post: IMarketingPost, runAt: Date, only?: string[]): Promise<number> {
  let n = 0;
  for (const t of post.targets) {
    if (only && !only.includes(String(t._id))) continue;
    if (t.status === 'published' || t.status === 'cancelled') continue;
    const generation = await MarketingPublishingJob.countDocuments({ postId: post._id, targetId: t._id });
    const job = await MarketingPublishingJob.create({
      workspaceId: ctx.workspaceId, postId: post._id, targetId: t._id, connectionId: t.connectionId, provider: t.provider, runAt, nextAttemptAt: runAt,
      status: 'queued', attempts: 0, maxAttempts: LIMITS.MAX_PUBLISH_ATTEMPTS, idempotencyKey: publishIdempotencyKey(String(post._id), String(t._id), runAt, generation), createdBy: ctx.actor?.id ?? null,
    });
    await MarketingPost.updateOne({ _id: post._id, 'targets._id': t._id }, { $set: { 'targets.$.status': 'scheduled', 'targets.$.jobId': job._id, 'targets.$.errorCode': null, 'targets.$.errorMessageSafe': null } });
    n++;
  }
  return n;
}

async function rescheduleJobs(ctx: AuditCtx, postId: mongoose.Types.ObjectId, runAt: Date): Promise<void> {
  await cancelQueuedJobs(postId, ctx.workspaceId);
  const post = await loadPost(ctx.workspaceId, String(postId));
  await enqueueTargets(ctx, post, runAt);
}

function assertApproved(post: IMarketingPost): void {
  if (post.approval.required && post.status !== 'approved' && post.status !== 'scheduled' && post.status !== 'failed' && post.status !== 'partially_published') {
    fail('APPROVAL_REQUIRED', 'This post needs to be approved before it can be scheduled or published.', { status: post.status });
  }
  if (post.approval.required && post.status === 'draft') fail('APPROVAL_REQUIRED', 'This post needs to be approved before it can be scheduled or published.');
}

export async function schedulePost(ctx: AuditCtx, id: string, input: Partial<ScheduleInput>): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, id);
  if (post.status === 'published') return fail('POST_ALREADY_PUBLISHED', 'This post is already published.');
  assertApproved(post);
  assertTransition(post.status, 'scheduled');
  const { scheduledAt, timezone } = resolveSchedule({ scheduledAt: input.scheduledAt ?? post.scheduledAt, local: input.local, timezone: input.timezone ?? post.timezone });
  const v = await validatePost(ctx.workspaceId, post);
  if (!v.valid) throwIssues(v.issues);
  if (post.status === 'scheduled') await cancelQueuedJobs(post._id, ctx.workspaceId);
  const failedOnly = (post.status === 'failed' || post.status === 'partially_published') ? post.targets.filter((t) => t.status === 'failed' || t.status === 'pending').map((t) => String(t._id)) : undefined;
  await MarketingPost.updateOne({ _id: post._id }, { $set: { status: 'scheduled', scheduledAt, timezone }, $inc: { version: 1 } });
  const n = await enqueueTargets(ctx, post, scheduledAt, failedOnly);
  if (!n) return fail('INVALID_STATE', 'There is nothing left to publish on this post.');
  await pushHistory(post._id, hist('scheduled', ctx, { from: post.status, to: 'scheduled', note: scheduledAt.toISOString() }));
  await recordAudit(ctx, 'post.scheduled', 'post', post._id, { scheduledAt, timezone, channels: post.targets.map((t) => t.provider) });
  return loadPost(ctx.workspaceId, id);
}

export async function publishNow(ctx: AuditCtx, id: string): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, id);
  if (post.status === 'published') return fail('POST_ALREADY_PUBLISHED', 'This post is already published.');
  if (post.status === 'publishing') return fail('ACTION_ALREADY_QUEUED', 'This post is already being published.');
  assertApproved(post);
  assertTransition(post.status, 'publishing');
  const v = await validatePost(ctx.workspaceId, post);
  if (!v.valid) throwIssues(v.issues);
  const now = new Date();
  const only = (post.status === 'failed' || post.status === 'partially_published') ? post.targets.filter((t) => t.status === 'failed' || t.status === 'pending').map((t) => String(t._id)) : undefined;
  if (post.status === 'scheduled') await cancelQueuedJobs(post._id, ctx.workspaceId);
  await MarketingPost.updateOne({ _id: post._id }, { $set: { status: 'publishing', scheduledAt: now }, $inc: { version: 1 } });
  const n = await enqueueTargets(ctx, post, now, only);
  if (!n) return fail('INVALID_STATE', 'There is nothing left to publish on this post.');
  await pushHistory(post._id, hist('publish_requested', ctx, { from: post.status, to: 'publishing' }));
  await recordAudit(ctx, 'post.publish_requested', 'post', post._id, { channels: post.targets.map((t) => t.provider) });
  return loadPost(ctx.workspaceId, id);
}

export async function cancelPost(ctx: AuditCtx, id: string): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, id);
  if (post.status === 'published') return fail('POST_ALREADY_PUBLISHED', 'This post is already published, so it cannot be cancelled.');
  if (!isCancellable(post.status)) return fail('INVALID_STATE', 'The platform has already been asked to publish this post, so it can no longer be cancelled.', { status: post.status });
  await cancelQueuedJobs(post._id, ctx.workspaceId);
  const targets = post.targets.map((t) => ({ ...plain(t), status: t.status === 'published' ? 'published' : 'cancelled', jobId: null }));
  await MarketingPost.updateOne({ _id: post._id }, { $set: { status: 'cancelled', targets }, $inc: { version: 1 }, $push: { history: { $each: [hist('cancelled', ctx, { from: post.status, to: 'cancelled' })], $slice: -LIMITS.MAX_HISTORY_ENTRIES } } });
  await recordAudit(ctx, 'post.cancelled', 'post', post._id);
  return loadPost(ctx.workspaceId, id);
}

export async function restorePost(ctx: AuditCtx, id: string): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, id);
  assertTransition(post.status, 'draft');
  const targets = post.targets.map((t) => ({ ...plain(t), status: 'pending', jobId: null, errorCode: null, errorMessageSafe: null }));
  await MarketingPost.updateOne({ _id: post._id }, { $set: { status: 'draft', targets, scheduledAt: null }, $inc: { version: 1 }, $push: { history: { $each: [hist('restored', ctx, { from: 'cancelled', to: 'draft' })], $slice: -LIMITS.MAX_HISTORY_ENTRIES } } });
  return loadPost(ctx.workspaceId, id);
}

export async function deletePost(ctx: AuditCtx, id: string): Promise<void> {
  const post = await loadPost(ctx.workspaceId, id);
  if (!['draft', 'cancelled'].includes(post.status)) return fail('INVALID_STATE', 'Only drafts and cancelled posts can be deleted. Cancel it first.', { status: post.status });
  await MarketingPost.updateOne({ _id: post._id }, { $set: { isDeleted: true, deletedAt: new Date() } });
  await recordAudit(ctx, 'post.deleted', 'post', post._id, { title: post.title });
}

/** Retry a failed target now. Safe only because the failure class was decided when it failed. */
export async function retryTarget(ctx: AuditCtx, postId: string, targetId: string): Promise<IMarketingPost> {
  const post = await loadPost(ctx.workspaceId, postId);
  const t = post.targets.find((x) => String(x._id) === targetId);
  if (!t) return notFound('Channel');
  if (t.status !== 'failed') return fail('INVALID_STATE', 'Only a failed channel can be retried.', { status: t.status });
  const last = await MarketingPublishingJob.findOne({ workspaceId: ctx.workspaceId, postId: post._id, targetId: t._id }).sort({ createdAt: -1 });
  if (last?.status === 'uncertain') return fail('INVALID_STATE', 'We cannot tell whether this one already went out. Check the platform, then choose "Mark as published" or "Retry anyway".');
  if (last?.lastErrorClass === 'auth') return fail('CONNECTION_REAUTH_REQUIRED', 'Reconnect the account before retrying.');
  const v = await validatePost(ctx.workspaceId, post);
  const mine = v.issues.filter((i) => i.severity === 'error' && (i.targetIndex === null || post.targets[i.targetIndex!] === t));
  if (mine.length) throwIssues(mine);
  const now = new Date();
  await enqueueTargets(ctx, post, now, [String(t._id)]);
  await MarketingPost.updateOne({ _id: post._id }, { $set: { status: derivePostStatus(post.targets.map((x) => (String(x._id) === targetId ? { status: 'scheduled' as const } : x))) } });
  await pushHistory(post._id, hist('retry_requested', ctx, { note: t.provider }));
  await recordAudit(ctx, 'post.retry_requested', 'post', post._id, { provider: t.provider });
  return loadPost(ctx.workspaceId, postId);
}

/**
 * A job ended `uncertain`: the platform may or may not have accepted the post and we cannot find out.
 * A person decides — we never guess, because guessing wrong either double-posts or silently drops a post.
 */
export async function resolveUncertain(ctx: AuditCtx, jobId: string, outcome: unknown, providerPostId?: unknown): Promise<IMarketingPost> {
  if (!mongoose.isValidObjectId(jobId)) return notFound('Job');
  const job = await MarketingPublishingJob.findOne({ _id: jobId, workspaceId: ctx.workspaceId });
  if (!job) return notFound('Job');
  if (job.status !== 'uncertain') return fail('INVALID_STATE', 'This job does not need a decision.');
  const choice = oneOf(outcome, ['retry', 'published', 'dismiss'] as const, 'outcome');
  const post = await loadPost(ctx.workspaceId, String(job.postId));
  if (choice === 'published') {
    const id = str(providerPostId ?? 'manual-confirmed', 'providerPostId', { max: 200 });
    await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { status: 'cancelled', cancelledAt: new Date(), lastErrorSafe: 'Confirmed as published by a person.' } });
    await MarketingPost.updateOne({ _id: post._id, 'targets._id': job.targetId }, { $set: { 'targets.$.status': 'published', 'targets.$.providerPostId': id, 'targets.$.publishedAt': new Date(), 'targets.$.errorCode': null, 'targets.$.errorMessageSafe': null } });
  } else if (choice === 'dismiss') {
    await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { status: 'cancelled', cancelledAt: new Date(), lastErrorSafe: 'Dismissed by a person.' } });
  } else {
    await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { status: 'cancelled', cancelledAt: new Date(), lastErrorSafe: 'Retried by a person after an unconfirmed attempt.' } });
    await enqueueTargets(ctx, post, new Date(), [String(job.targetId)]);
  }
  await settlePostStatus(post._id as any);
  await pushHistory(post._id, hist('uncertain_resolved', ctx, { note: choice }));
  await recordAudit(ctx, 'post.uncertain_resolved', 'post', post._id, { outcome: choice });
  return loadPost(ctx.workspaceId, String(post._id));
}

/**
 * Recompute a post's status from its targets and write it, re-checking until stable.
 * Two channels finishing at the same instant can each compute from a half-updated view;
 * the loop guarantees the LAST writer sees both updates.
 */
export async function settlePostStatus(postId: mongoose.Types.ObjectId | string): Promise<PostStatus | null> {
  for (let i = 0; i < 6; i++) {
    const post = await MarketingPost.findById(postId).select('status targets');
    if (!post) return null;
    const next = derivePostStatus(post.targets);
    if (next === post.status) return next;
    if (post.status === 'published' || post.status === 'cancelled') return post.status;
    await MarketingPost.updateOne({ _id: postId, status: post.status }, { $set: { status: next } });
  }
  return null;
}

// ── Read models ─────────────────────────────────────────────────────────────
export async function publicPosts(workspaceId: string, posts: IMarketingPost[]) {
  const connIds = [...new Set(posts.flatMap((p) => p.targets.map((t) => String(t.connectionId))))];
  const postIds = posts.map((p) => p._id);
  const [conns, jobs] = await Promise.all([
    MarketingConnection.find({ workspaceId, _id: { $in: connIds } }).select('provider displayName username status sandbox').lean(),
    MarketingPublishingJob.find({ workspaceId, postId: { $in: postIds } }).sort({ createdAt: -1 }).select('postId targetId status attempts maxAttempts nextAttemptAt lastErrorCode lastErrorClass lastErrorSafe deadLetteredAt providerPostId').lean(),
  ]);
  const cmap = new Map(conns.map((c) => [String(c._id), c]));
  const latestJob = new Map<string, any>();
  for (const j of jobs) { const k = `${j.postId}:${j.targetId}`; if (!latestJob.has(k)) latestJob.set(k, j); }
  return posts.map((p) => ({
    id: String(p._id), title: p.title, contentType: p.contentType, status: p.status, campaignId: p.campaignId ? String(p.campaignId) : null,
    scheduledAt: p.scheduledAt ?? null, timezone: p.timezone, version: p.version, aiAssisted: p.aiAssisted, utm: p.utm,
    approval: { required: p.approval.required, requestedAt: p.approval.requestedAt ?? null, approvedAt: p.approval.approvedAt ?? null, rejectedReason: p.approval.rejectedReason ?? null },
    createdBy: String(p.createdBy), ownerId: p.ownerId ? String(p.ownerId) : null, createdAt: p.createdAt, updatedAt: p.updatedAt,
    sandbox: p.targets.some((t) => cmap.get(String(t.connectionId))?.sandbox),
    targets: p.targets.map((t) => {
      const c: any = cmap.get(String(t.connectionId)); const j = latestJob.get(`${p._id}:${t._id}`);
      return {
        id: String(t._id), connectionId: String(t.connectionId), provider: t.provider, accountName: c?.displayName ?? 'Disconnected account', accountStatus: c?.status ?? 'disconnected',
        caption: t.caption, hashtags: t.hashtags, mediaIds: t.mediaIds.map(String), altTexts: t.altTexts, providerOptions: t.providerOptions ?? {}, status: t.status,
        providerPostId: t.providerPostId ?? null, providerPostUrl: t.providerPostUrl ?? null, publishedAt: t.publishedAt ?? null, errorCode: t.errorCode ?? null, errorMessage: t.errorMessageSafe ?? null,
        job: j ? { id: String(j._id), status: j.status, attempts: j.attempts, maxAttempts: j.maxAttempts, nextAttemptAt: j.nextAttemptAt, errorClass: j.lastErrorClass ?? null, deadLettered: !!j.deadLetteredAt, needsDecision: j.status === 'uncertain' } : null,
      };
    }),
  }));
}
export const publicPost = async (workspaceId: string, p: IMarketingPost) => (await publicPosts(workspaceId, [p]))[0];

export { POST_STATUSES, PROVIDERS, EDITABLE_STATUSES };
export type { ContentType, IPostTarget };


/**
 * Per-channel publishing attempts for the detail panel: when each attempt ran, how it ended, and a safe error code.
 * Provider payloads, tokens and provider-side references are deliberately NOT included.
 */
export async function listAttempts(workspaceId: string, postId: string) {
  const post = mongoose.isValidObjectId(postId) ? await MarketingPost.findOne({ _id: postId, workspaceId }).select('targets').lean() : null;
  if (!post) return notFound('Post');
  const Job = (await import('../../models/MarketingPublishingJob')).default;
  const Attempt = (await import('../../models/MarketingPublishingAttempt')).default;
  const jobs = await Job.find({ workspaceId, postId }).sort({ createdAt: 1 }).lean();
  const attempts = jobs.length ? await Attempt.find({ workspaceId, jobId: { $in: jobs.map((j) => j._id) } }).sort({ attemptNo: 1 }).lean() : [];
  return jobs.map((j: any) => ({
    targetId: String(j.targetId), provider: j.provider, jobStatus: j.status, attempts: j.attempts, maxAttempts: j.maxAttempts,
    runAt: j.runAt, nextAttemptAt: j.nextAttemptAt ?? null, deadLetteredAt: j.deadLetteredAt ?? null,
    lastError: j.lastErrorCode ? { code: j.lastErrorCode, class: j.lastErrorClass ?? null, message: j.lastErrorSafe ?? null } : null,
    history: attempts.filter((a: any) => String(a.jobId) === String(j._id)).map((a: any) => ({ attemptNo: a.attemptNo, startedAt: a.startedAt, finishedAt: a.finishedAt ?? null, outcome: a.outcome, errorCode: a.safeErrorCode ?? null, errorClass: a.errorClass ?? null, httpStatus: a.httpStatus ?? null, correlationId: a.correlationId ?? null })),
  }));
}
