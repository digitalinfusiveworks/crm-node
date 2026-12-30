import { isSwitchedOff } from '../workspaceSwitch';
import crypto from 'crypto';
import os from 'os';
import mongoose from 'mongoose';
import MarketingCampaign from '../../models/MarketingCampaign';
import MarketingPost, { IMarketingPost, IPostTarget } from '../../models/MarketingPost';
import MarketingPublishingAttempt from '../../models/MarketingPublishingAttempt';
import MarketingPublishingJob, { IMarketingPublishingJob } from '../../models/MarketingPublishingJob';
import { LIMITS } from '../../config/marketing';
import { createActivityNotification } from '../notificationService';
import { getPresignedDownloadUrl, s3Configured } from '../s3Service';
import { recordAudit, systemCtx } from './auditService';
import { adapterContext, markNeedsReauth } from './connectionService';
import { MarketingError } from './errors';
import { loadMedia, toMediaLike } from './mediaService';
import { composeCaption, requiredCapability, validateTarget } from './postRules';
import { settlePostStatus } from './publishingService';
import { ProviderHttpError, ProviderPendingError, PublishMedia } from './providers/types';
import { FailureClassification, backoffMs, classifyProviderFailure } from './retryRules';
import { redactSecrets } from './tokenCrypto';
import { logEvent } from './log';
import { applyUtmToText, resolveUtm } from './utm';
import { effectiveCapabilities } from './providers/registry';

/**
 * Publishing worker (handover §10). Same durable-queue pattern as EmailOutbox in this
 * codebase: rows are claimed atomically with a LEASE, so several instances are safe and a
 * worker that dies mid-call is reclaimed when its lease lapses.
 *
 * Retry safety is the hard part, and it is handled like this:
 *   1. An attempt row is written BEFORE the provider is called. A row still 'started' when
 *      the job is reclaimed means "the provider may have accepted that" → reconcile, never repeat.
 *   2. A provider-side handle (Instagram container) is persisted the moment we get it, so a
 *      retry resumes it instead of creating a second post.
 *   3. Failures are classified (retryRules.ts). Only provably-safe failures are retried
 *      automatically; an 'uncertain' one stops and asks a person.
 *   4. Anything unexpected thrown from inside a publish call is treated as uncertain too —
 *      a bug AFTER the provider said yes must not cause a duplicate post.
 */
const OWNER = `${os.hostname()}:${process.pid}`;
export type JobOutcome = 'succeeded' | 'retry' | 'dead' | 'uncertain' | 'cancelled' | 'deferred';

export async function claimJob(now: Date = new Date()): Promise<IMarketingPublishingJob | null> {
  return MarketingPublishingJob.findOneAndUpdate(
    { $or: [{ status: 'queued', nextAttemptAt: { $lte: now } }, { status: 'running', leaseUntil: { $lte: now } }] },
    { $set: { status: 'running', leaseOwner: OWNER, leaseUntil: new Date(now.getTime() + LIMITS.JOB_LEASE_MS) }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, returnDocument: 'after' },
  );
}

const safe = (m: unknown) => redactSecrets(String(m ?? '')).slice(0, 300);

type Id = mongoose.Types.ObjectId | string;
async function setTarget(postId: Id, targetId: Id, fields: Record<string, any>): Promise<void> {
  const set: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields)) set[`targets.$.${k}`] = v;
  await MarketingPost.updateOne({ _id: postId, 'targets._id': targetId }, { $set: set });
}
const history = (postId: Id, action: string, note?: string) =>
  MarketingPost.updateOne({ _id: postId }, { $push: { history: { $each: [{ at: new Date(), action, actorModel: 'System', note: note ?? null }], $slice: -LIMITS.MAX_HISTORY_ENTRIES } } });

async function finishAttempt(job: IMarketingPublishingJob, outcome: string, extra: Record<string, any> = {}) {
  await MarketingPublishingAttempt.updateOne({ jobId: job._id, attemptNo: job.attempts }, { $set: { outcome, finishedAt: new Date(), ...extra } });
}

async function notifyFailure(post: IMarketingPost, target: IPostTarget, message: string): Promise<void> {
  try {
    const { getSettings } = await import('./settingsService');
    const settings = await getSettings(String(post.workspaceId));
    if (!settings.notifications.onPublishFailure) return;
    await createActivityNotification({
      workspaceId: String(post.workspaceId), actorId: null, baseRecipientIds: [String(post.createdBy), post.ownerId ? String(post.ownerId) : null],
      event: 'marketing_publish_failed', title: 'A post could not be published', message: `"${post.title}" did not go out to ${target.provider}. ${message}`, link: '/dashboard/marketing/queue',
    });
  } catch (e) { console.error('[marketing/publish] notification failed', (e as any)?.message); }
}

async function succeed(job: IMarketingPublishingJob, post: IMarketingPost, target: IPostTarget, r: { providerPostId: string; providerPostUrl?: string | null }, via = 'worker'): Promise<JobOutcome> {
  await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { status: 'succeeded', providerPostId: r.providerPostId, leaseUntil: null, lastErrorCode: null, lastErrorSafe: null } });
  await setTarget(post._id, target._id, { status: 'published', providerPostId: r.providerPostId, providerPostUrl: r.providerPostUrl ?? null, publishedAt: new Date(), errorCode: null, errorMessageSafe: null });
  await settlePostStatus(post._id as any);
  await history(post._id, 'target_published', `${target.provider}${via === 'reconciled' ? ' (confirmed with the platform)' : ''}`);
  await recordAudit(systemCtx(String(post.workspaceId)), 'post.published', 'post', post._id, { provider: target.provider, providerPostId: r.providerPostId, via });
  return 'succeeded';
}

async function failTarget(job: IMarketingPublishingJob, post: IMarketingPost, target: IPostTarget, c: Pick<FailureClassification, 'errorCode' | 'safeMessage' | 'failureClass'>, status: 'dead' | 'uncertain'): Promise<JobOutcome> {
  await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { status, leaseUntil: null, lastErrorCode: c.errorCode, lastErrorClass: c.failureClass, lastErrorSafe: c.safeMessage, ...(status === 'dead' ? { deadLetteredAt: new Date() } : {}) } });
  await setTarget(post._id, target._id, { status: 'failed', errorCode: c.errorCode, errorMessageSafe: c.safeMessage });
  await settlePostStatus(post._id as any);
  await history(post._id, status === 'dead' ? 'target_failed' : 'target_uncertain', `${target.provider}: ${c.errorCode}`);
  logEvent(status === 'dead' ? 'error' : 'warn', status === 'dead' ? 'publish.dead_letter' : 'publish.uncertain', { jobId: String(job._id), workspaceId: String(job.workspaceId), provider: job.provider, code: c.errorCode, failureClass: c.failureClass, attempts: job.attempts });
  await notifyFailure(post, target, c.safeMessage);
  // A failed publish can itself trigger a workflow ("when a post fails, tell the team"). Never allowed to break the worker.
  try {
    const { enqueueEvent } = await import('./automationService');
    await enqueueEvent(String(post.workspaceId), { kind: 'post_failed', provider: job.provider, providerAccountId: String(job.connectionId), connectionId: String(job.connectionId), eventId: `${job._id}:${status}`, text: c.safeMessage, postTitle: post.title });
  } catch (e) { logEvent('warn', 'automation.post_failed_enqueue_failed', { jobId: String(job._id), error: String((e as any)?.message) }); }
  return status;
}

async function requeue(job: IMarketingPublishingJob, delayMs: number, patch: Record<string, any> = {}, c?: FailureClassification): Promise<JobOutcome> {
  await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { status: 'queued', leaseOwner: null, leaseUntil: null, nextAttemptAt: new Date(Date.now() + delayMs), ...(c ? { lastErrorCode: c.errorCode, lastErrorClass: c.failureClass, lastErrorSafe: c.safeMessage } : {}), ...patch } });
  return 'retry';
}

export async function processJob(job: IMarketingPublishingJob): Promise<JobOutcome> {
  const ws = String(job.workspaceId);
  const post = await MarketingPost.findOne({ _id: job.postId, workspaceId: ws, isDeleted: false });
  const target = post?.targets.find((t) => String(t._id) === String(job.targetId));
  if (!post || !target || post.status === 'cancelled' || target.status === 'cancelled' || target.status === 'published') {
    await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { status: 'cancelled', cancelledAt: new Date(), leaseUntil: null } });
    return 'cancelled';
  }

  // ── Was a previous attempt cut off mid-call? Then the provider may already have the post. ──
  const prior = job.attempts > 1 ? await MarketingPublishingAttempt.findOne({ jobId: job._id, attemptNo: { $lt: job.attempts }, outcome: 'started' }) : null;

  // ── Is this still allowed, right now? (connection health, pause, capability) ──
  let mediaDocs;
  try { mediaDocs = await loadMedia(ws, target.mediaIds); }
  catch (e: any) { return failTarget(job, post, target, { errorCode: 'MEDIA_VALIDATION_FAILED', safeMessage: safe(e.message), failureClass: 'validation' }, 'dead'); }
  const mediaLike = mediaDocs.map(toMediaLike);
  let c: Awaited<ReturnType<typeof adapterContext>>;
  try { c = await adapterContext(ws, job.connectionId, { need: requiredCapability(post.contentType, mediaLike) }); }
  catch (e: any) {
    if (e instanceof MarketingError && (e.code === 'MARKETING_PAUSED' || e.code === 'PROVIDER_NOT_ENABLED')) {
      // Not the post's fault and nothing was sent: wait, and don't burn an attempt.
      await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { status: 'queued', leaseOwner: null, leaseUntil: null, nextAttemptAt: new Date(Date.now() + 5 * 60_000), lastErrorCode: e.code, lastErrorSafe: e.message }, $inc: { attempts: -1 } });
      return 'deferred';
    }
    if (e instanceof MarketingError) return failTarget(job, post, target, { errorCode: e.code, safeMessage: safe(e.message), failureClass: e.code === 'CONNECTION_REAUTH_REQUIRED' ? 'auth' : 'permanent' }, 'dead');
    return requeue(job, backoffMs(job.attempts));
  }
  const { ctx, adapter, connection, settings } = c;
  const issues = validateTarget(post.contentType, {
    provider: connection.provider, caption: target.caption, hashtags: target.hashtags, media: mediaLike, connectionStatus: connection.status, connectionName: connection.displayName,
    capabilities: effectiveCapabilities({ provider: connection.provider, scopes: connection.scopes, status: connection.status }, { pausedProviders: settings.pausedProviders }),
  }, 0);
  const firstError = issues.find((i) => i.severity === 'error');
  if (firstError) return failTarget(job, post, target, { errorCode: firstError.code as any, safeMessage: firstError.message, failureClass: 'validation' }, 'dead');
  if (!adapter.publish) return failTarget(job, post, target, { errorCode: 'UNSUPPORTED_CAPABILITY', safeMessage: 'Publishing is not available for this account.', failureClass: 'permanent' }, 'dead');

  // ── Reconcile BEFORE doing anything that could duplicate ──
  if (prior) {
    await MarketingPublishingAttempt.updateOne({ _id: prior._id }, { $set: { outcome: 'uncertain', finishedAt: new Date(), safeErrorCode: 'WORKER_LOST' } });
    const chk = adapter.checkPublishStatus ? await adapter.checkPublishStatus(ctx, job.providerRequestRef ?? null).catch(() => ({ state: 'unknown' as const })) : { state: 'unknown' as const };
    if (chk.state === 'published') return succeed(job, post, target, chk, 'reconciled');
    if (chk.state === 'pending') return requeue(job, 30_000, { attempts: Math.max(0, job.attempts - 1) });
    if (chk.state === 'unknown') return failTarget(job, post, target, { errorCode: 'PROVIDER_UNAVAILABLE', safeMessage: 'We could not confirm whether this post went out before an interruption. Check the platform, then choose how to proceed.', failureClass: 'uncertain' }, 'uncertain');
    // 'not_published' → safe to go on (resuming any container we hold)
  }

  // ── Build the request ──
  let caption = composeCaption(target.caption, target.hashtags);
  if (post.utm?.enabled) {
    const campaign = post.campaignId ? await MarketingCampaign.findOne({ _id: post.campaignId, workspaceId: ws }).select('utm').lean() : null;
    caption = applyUtmToText(caption, resolveUtm([{ source: settings.tracking?.utmSource, medium: settings.tracking?.utmMedium }, campaign?.utm, post.utm], connection.provider)).text;
  }
  const media: PublishMedia[] = [];
  for (let i = 0; i < mediaDocs.length; i++) {
    const m = mediaDocs[i];
    if (!connection.sandbox && !s3Configured()) return failTarget(job, post, target, { errorCode: 'PROVIDER_NOT_ENABLED', safeMessage: 'File storage is not configured, so media cannot be sent to the platform.', failureClass: 'permanent' }, 'dead');
    media.push({ url: connection.sandbox ? `sandbox://media/${m._id}` : await getPresignedDownloadUrl({ key: m.storageKey, previewMimeType: m.mimeType, expiresInSeconds: 3600 }), kind: m.kind, mimeType: m.mimeType, altText: target.altTexts[i] || m.altText || undefined });
  }

  // ── Record intent, THEN call ──
  try {
    await MarketingPublishingAttempt.create({ workspaceId: ws, jobId: job._id, attemptNo: job.attempts, correlationId: crypto.randomUUID(), outcome: 'started' });
  } catch (e: any) { if (e?.code === 11000) return 'cancelled'; throw e; }
  await setTarget(post._id, target._id, { status: 'publishing', errorCode: null, errorMessageSafe: null });
  await settlePostStatus(post._id as any);

  try {
    const result = await adapter.publish!(ctx, {
      contentType: post.contentType, caption, media, options: target.providerOptions ?? {}, idempotencyKey: job.idempotencyKey, resumeRef: job.providerRequestRef ?? null,
      onRequestRef: async (ref) => { await MarketingPublishingJob.updateOne({ _id: job._id }, { $set: { providerRequestRef: ref } }); job.providerRequestRef = ref; },
    });
    await finishAttempt(job, 'success', { providerRef: result.providerPostId });
    return await succeed(job, post, target, result);
  } catch (err: any) {
    // The platform is still working on it (e.g. a video). Not a failure — come back, with the same handle.
    if (err instanceof ProviderPendingError) {
      await finishAttempt(job, 'transient_error', { safeErrorCode: 'PROVIDER_PROCESSING', providerRef: err.requestRef });
      if (job.attempts >= job.maxAttempts * 3) return failTarget(job, post, target, { errorCode: 'PROVIDER_UNAVAILABLE', safeMessage: 'The platform is taking too long to process the media.', failureClass: 'transient' }, 'dead');
      await setTarget(post._id, target._id, { status: 'scheduled' });
      return requeue(job, err.retryInSeconds * 1000, { providerRequestRef: err.requestRef });
    }
    const cls: FailureClassification = err instanceof ProviderHttpError
      ? classifyProviderFailure(err.failure)
      // Something unexpected AFTER a provider call may mean the provider said yes. Never retry that blindly.
      : { failureClass: 'uncertain', retryable: false, errorCode: 'INTERNAL_ERROR', safeMessage: 'Something went wrong after the platform was contacted. Check the platform before retrying.' };
    if (!(err instanceof ProviderHttpError)) console.error('[marketing/publish] unexpected error in adapter.publish', job._id, safe(err?.message));
    await finishAttempt(job, cls.failureClass === 'uncertain' ? 'uncertain' : cls.retryable ? 'transient_error' : 'permanent_error', { safeErrorCode: cls.errorCode, errorClass: cls.failureClass, httpStatus: cls.httpStatus ?? null });

    if (cls.failureClass === 'auth' || cls.failureClass === 'permission') await markNeedsReauth(job.connectionId, cls.safeMessage);
    if (cls.failureClass === 'uncertain') {
      // If we hold a provider handle we can ask the platform; otherwise a person decides.
      if (job.providerRequestRef && adapter.checkPublishStatus) {
        const chk = await adapter.checkPublishStatus(ctx, job.providerRequestRef).catch(() => ({ state: 'unknown' as const }));
        if (chk.state === 'published') return succeed(job, post, target, chk, 'reconciled');
        if (chk.state === 'not_published' && job.attempts < job.maxAttempts) { await setTarget(post._id, target._id, { status: 'scheduled' }); return requeue(job, backoffMs(job.attempts), {}, cls); }
        if (chk.state === 'pending') { await setTarget(post._id, target._id, { status: 'scheduled' }); return requeue(job, 30_000, {}, cls); }
      }
      return failTarget(job, post, target, cls, 'uncertain');
    }
    if (cls.retryable && job.attempts < job.maxAttempts) {
      await setTarget(post._id, target._id, { status: 'scheduled', errorMessageSafe: `${cls.safeMessage} (attempt ${job.attempts} of ${job.maxAttempts})` });
      return requeue(job, backoffMs(job.attempts, { retryAfterSeconds: cls.retryAfterSeconds }), {}, cls);
    }
    return failTarget(job, post, target, cls, 'dead');
  }
}

let running = false;
/** One tick: process up to `limit` due jobs. Never overlaps itself within a process. */
export async function processDueJobs(limit = 10): Promise<number> {
  if (running) return 0;
  running = true;
  let n = 0;
  try {
    while (n < limit) {
      const job = await claimJob();
      if (!job) break;
      if (await isSwitchedOff(job.workspaceId, 'marketing.publish')) {
        // The post stays scheduled and goes out once publishing is switched back on.
        await MarketingPublishingJob.updateOne({ _id: job._id, status: 'running' }, { $set: { status: 'queued', leaseUntil: null, nextAttemptAt: new Date(Date.now() + 15 * 60_000) }, $inc: { attempts: -1 } });
        n++;
        continue;
      }
      try { await processJob(job); }
      catch (e: any) {
        // Our own bug: release the job for another try rather than leaving it leased for 5 minutes.
        console.error('[marketing/publish] processJob crashed', job._id, safe(e?.message));
        await MarketingPublishingJob.updateOne({ _id: job._id, status: 'running' }, { $set: { status: 'queued', leaseUntil: null, nextAttemptAt: new Date(Date.now() + 60_000), lastErrorSafe: 'Internal error; will retry.' } });
      }
      n++;
    }
  } finally { running = false; }
  return n;
}
