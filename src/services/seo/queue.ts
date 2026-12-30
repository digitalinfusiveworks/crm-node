import mongoose from 'mongoose';
import SeoAuditJob, { ISeoAuditJob } from '../../models/SeoAuditJob';
import SeoAuditRun, { ISeoAuditRun } from '../../models/SeoAuditRun';
import SeoAuditSchedule from '../../models/SeoAuditSchedule';
import SeoPage, { ISeoPage } from '../../models/SeoPage';
import { AuditMode, MAX_ITEM_ATTEMPTS, STALE_ITEM_MS, Trigger } from './constants';
import { buildAuditUrl, getSettings, resolveBaseUrl } from './settings';
import { executeAuditRun, AuditDeps } from './auditEngine';
import { notify } from './notify';
import { computeNextRun } from './schedule';
import { ensureDefaultTemplate } from './templates';

export interface EnqueueArgs {
  pageIds: Array<string | mongoose.Types.ObjectId>;
  mode?: AuditMode;
  trigger: Trigger;
  type: 'single' | 'bulk' | 'scheduled';
  scopeLabel: string;
  requestedBy?: string;
  requestedByName?: string;
  scheduleId?: mongoose.Types.ObjectId | string;
  verifyIssueIds?: Array<string | mongoose.Types.ObjectId>;
}
export interface EnqueueResult {
  job: ISeoAuditJob | null;
  queued: Array<{ pageId: string; runId: string }>;
  skipped: Array<{ pageId: string; reason: string; runId?: string }>;
}

const isDup = (err: any) => err?.code === 11000;

/**
 * Put audits on the queue. One queued run per page is created up front (so the UI can show "queued"), and the
 * database refuses a second active run for the same page — such pages are reported as skipped, not duplicated.
 */
export async function enqueueAudits(a: EnqueueArgs): Promise<EnqueueResult> {
  const settings = await getSettings();
  const base = resolveBaseUrl(settings);
  const result: EnqueueResult = { job: null, queued: [], skipped: [] };
  if (!base) {
    for (const id of a.pageIds) result.skipped.push({ pageId: String(id), reason: 'No website address is configured (Audit settings → Website address).' });
    return result;
  }
  await ensureDefaultTemplate();
  const ids = [...new Set(a.pageIds.map(String))];
  const pages = await SeoPage.find({ _id: { $in: ids } });
  const byId = new Map(pages.map((p) => [String(p._id), p]));
  const items: ISeoAuditJob['items'] = [];
  const jobId = new mongoose.Types.ObjectId();

  for (const id of ids) {
    const page = byId.get(id) as ISeoPage | undefined;
    if (!page) { result.skipped.push({ pageId: id, reason: 'Page not found.' }); continue; }
    if (!page.isActive) { result.skipped.push({ pageId: id, reason: 'The page is no longer public.' }); continue; }
    if (!page.seoAuditEnabled) { result.skipped.push({ pageId: id, reason: 'Auditing is switched off for this page.' }); continue; }
    try {
      const run = await SeoAuditRun.create({
        publicPageId: page._id, url: buildAuditUrl(base, page.path), pageType: page.pageType, triggerType: a.trigger, auditMode: a.mode || 'html',
        status: 'queued', createdBy: a.requestedBy && mongoose.Types.ObjectId.isValid(a.requestedBy) ? a.requestedBy : undefined, createdByName: a.requestedByName,
        jobId, verifyIssueIds: (a.verifyIssueIds || []).map((x) => new mongoose.Types.ObjectId(String(x))),
      });
      items.push({ publicPageId: page._id as mongoose.Types.ObjectId, runId: run._id as mongoose.Types.ObjectId, status: 'queued', attempts: 0 });
      result.queued.push({ pageId: id, runId: String(run._id) });
    } catch (err: any) {
      if (!isDup(err)) throw err;
      const active = await SeoAuditRun.findOne({ publicPageId: page._id, status: { $in: ['queued', 'running'] } }).select('_id').lean();
      result.skipped.push({ pageId: id, reason: 'An audit is already queued or running for this page.', runId: active ? String(active._id) : undefined });
    }
  }
  if (!items.length) return result;

  result.job = await SeoAuditJob.create({
    _id: jobId, type: a.type, trigger: a.trigger, scopeLabel: a.scopeLabel, status: 'queued', mode: a.mode || 'html', items,
    scheduleId: a.scheduleId, requestedBy: a.requestedBy && mongoose.Types.ObjectId.isValid(a.requestedBy) ? a.requestedBy : undefined, requestedByName: a.requestedByName,
    verifyIssueIds: (a.verifyIssueIds || []).map((x) => new mongoose.Types.ObjectId(String(x))),
  });
  await SeoPage.updateMany({ _id: { $in: items.map((i) => i.publicPageId) } }, { $set: { auditStatus: 'queued' } });
  return result;
}

// ── claiming ────────────────────────────────────────────────────────────────────────────────────
export interface Claimed { jobId: mongoose.Types.ObjectId; itemId: mongoose.Types.ObjectId; runId: mongoose.Types.ObjectId; pageId: mongoose.Types.ObjectId }

/**
 * Take the oldest queued item of the oldest open job — in ONE atomic update, so two workers (or two server
 * instances) can never run the same audit. `returnDocument: before` shows which array element the positional
 * operator matched: the first one still queued.
 */
export async function claimNextItem(now = new Date()): Promise<Claimed | null> {
  const before = await SeoAuditJob.findOneAndUpdate(
    { status: { $in: ['queued', 'running'] }, items: { $elemMatch: { status: 'queued' } } },
    { $set: { 'items.$.status': 'running', 'items.$.startedAt': now, status: 'running' }, $inc: { 'items.$.attempts': 1 }, $min: { startedAt: now } },
    { sort: { createdAt: 1 }, returnDocument: 'before' },
  );
  if (!before) return null;
  const item = before.items.find((i) => i.status === 'queued');
  if (!item || !item.runId) return null;
  return { jobId: before._id as mongoose.Types.ObjectId, itemId: item._id as mongoose.Types.ObjectId, runId: item.runId, pageId: item.publicPageId };
}

const TRANSIENT = /^fetch_(timeout|network)$/;

async function setItem(jobId: mongoose.Types.ObjectId, itemId: mongoose.Types.ObjectId, set: Record<string, any>): Promise<void> {
  const $set: Record<string, any> = {};
  for (const [k, v] of Object.entries(set)) $set[`items.$.${k}`] = v;
  await SeoAuditJob.updateOne({ _id: jobId, 'items._id': itemId }, { $set });
}

/** Run one claimed item, record how it went, retry a transient network failure a limited number of times, and close the job when it was the last. */
export async function processClaimed(c: Claimed, deps: Partial<AuditDeps> = {}): Promise<void> {
  let run: ISeoAuditRun | null = null;
  let crash: string | undefined;
  try { run = await executeAuditRun(c.runId, deps); } catch (err: any) { crash = String(err?.message || err); }
  const now = new Date();

  if (run?.status === 'completed') {
    await setItem(c.jobId, c.itemId, { status: 'done', finishedAt: now });
  } else {
    const message = crash || run?.errorDetails?.message || (run?.status === 'cancelled' ? 'Cancelled' : 'The audit did not finish.');
    const job = await SeoAuditJob.findById(c.jobId).select('items mode trigger requestedBy verifyIssueIds').lean();
    const attempts = job?.items.find((i) => String(i._id) === String(c.itemId))?.attempts ?? MAX_ITEM_ATTEMPTS;
    if (run?.status === 'failed' && TRANSIENT.test(run.errorDetails?.type || '') && attempts < MAX_ITEM_ATTEMPTS && job) {
      try { // a fresh run for the retry; the failed one stays in the history
        const fresh = await SeoAuditRun.create({ publicPageId: c.pageId, url: run.url, pageType: run.pageType, triggerType: run.triggerType, auditMode: run.auditMode, status: 'queued', createdBy: run.createdBy, createdByName: run.createdByName, jobId: c.jobId, verifyIssueIds: run.verifyIssueIds });
        await setItem(c.jobId, c.itemId, { status: 'queued', runId: fresh._id, error: message.slice(0, 500) });
        await SeoPage.updateOne({ _id: c.pageId }, { $set: { auditStatus: 'queued' } });
        return;
      } catch (err) { console.error('[seo/queue] could not requeue', err); }
    }
    await setItem(c.jobId, c.itemId, { status: run?.status === 'cancelled' ? 'cancelled' : 'failed', finishedAt: now, error: message.slice(0, 500) });
  }
  await finalizeJobIfDone(c.jobId);
}

/** When no item is queued or running any more, give the job its final status — once, even if two workers finish together — and tell the requester. */
export async function finalizeJobIfDone(jobId: mongoose.Types.ObjectId | string): Promise<ISeoAuditJob | null> {
  const job = await SeoAuditJob.findById(jobId);
  if (!job || ['completed', 'completed_with_errors', 'failed', 'cancelled'].includes(job.status)) return job;
  if (job.items.some((i) => i.status === 'queued' || i.status === 'running')) return job;
  const done = job.items.filter((i) => i.status === 'done').length;
  const failed = job.items.filter((i) => i.status === 'failed').length;
  const status = failed === 0 && done > 0 ? 'completed' : done === 0 && failed > 0 ? 'failed' : failed > 0 ? 'completed_with_errors' : job.items.every((i) => i.status === 'cancelled' || i.status === 'skipped') ? 'cancelled' : 'completed';
  const won = await SeoAuditJob.findOneAndUpdate({ _id: job._id, status: { $in: ['queued', 'running'] } }, { $set: { status, finishedAt: new Date() } }, { returnDocument: 'after' });
  if (!won) return SeoAuditJob.findById(jobId);

  if (won.type !== 'single') {
    let recipient: mongoose.Types.ObjectId | undefined = won.requestedBy;
    if (!recipient && won.scheduleId) recipient = (await SeoAuditSchedule.findById(won.scheduleId).select('createdBy').lean())?.createdBy as any;
    const title = status === 'failed' ? `${won.scopeLabel}: audit failed` : status === 'completed_with_errors' ? `${won.scopeLabel}: audit finished with errors` : `${won.scopeLabel}: audit complete`;
    await notify(recipient, { type: won.type === 'scheduled' ? 'scheduled_audit_done' : status === 'failed' ? 'bulk_audit_failed' : 'bulk_audit_done', title, body: `${done} page${done === 1 ? '' : 's'} audited${failed ? `, ${failed} failed` : ''}.`, jobId: won._id as any });
  }
  return won;
}

/** One pass of the worker: start up to `concurrency` audits and wait for them. Returns how many ran. */
export async function runWorkerTick(concurrency: number, deps: Partial<AuditDeps> = {}): Promise<number> {
  const claimed: Claimed[] = [];
  for (let i = 0; i < concurrency; i++) {
    const c = await claimNextItem();
    if (!c) break;
    claimed.push(c);
  }
  await Promise.all(claimed.map((c) => processClaimed(c, deps).catch((err) => console.error('[seo/queue] item crashed', err))));
  return claimed.length;
}

/** Items still "running" long after they started belonged to a worker that died; put them back, or fail them after too many tries. */
export async function recoverStaleItems(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_ITEM_MS);
  const jobs = await SeoAuditJob.find({ status: { $in: ['queued', 'running'] }, items: { $elemMatch: { status: 'running', startedAt: { $lt: cutoff } } } });
  let n = 0;
  for (const job of jobs) {
    for (const item of job.items) {
      if (item.status !== 'running' || !item.startedAt || item.startedAt >= cutoff) continue;
      const retry = item.attempts < MAX_ITEM_ATTEMPTS;
      if (item.runId) await SeoAuditRun.updateOne({ _id: item.runId, status: 'running' }, retry ? { $set: { status: 'queued' }, $unset: { startedAt: '' } } : { $set: { status: 'failed', isActive: false, completedAt: now, errorDetails: { type: 'stale', message: 'The audit stopped responding.' } } });
      await setItem(job._id as any, item._id as any, retry ? { status: 'queued' } : { status: 'failed', finishedAt: now, error: 'The audit stopped responding.' });
      n++;
    }
    await finalizeJobIfDone(job._id as any);
  }
  return n;
}

export async function cancelJob(jobId: string): Promise<ISeoAuditJob | null> {
  const job = await SeoAuditJob.findById(jobId);
  if (!job || ['completed', 'completed_with_errors', 'failed', 'cancelled'].includes(job.status)) return job;
  const queued = job.items.filter((i) => i.status === 'queued');
  await SeoAuditJob.updateOne({ _id: job._id }, { $set: { 'items.$[q].status': 'cancelled', 'items.$[q].finishedAt': new Date() } }, { arrayFilters: [{ 'q.status': 'queued' }] });
  const runIds = queued.map((i) => i.runId).filter((x): x is mongoose.Types.ObjectId => !!x);
  if (runIds.length) await SeoAuditRun.updateMany({ _id: { $in: runIds }, status: 'queued' }, { $set: { status: 'cancelled', isActive: false, completedAt: new Date() } });
  await SeoPage.updateMany({ _id: { $in: queued.map((i) => i.publicPageId) }, auditStatus: 'queued' }, { $set: { auditStatus: 'never' } });
  // Anything already running finishes on its own; the job closes when it does.
  return finalizeJobIfDone(job._id as any).then(() => SeoAuditJob.findById(jobId));
}

/** Re-queue the failed and cancelled items of a finished job, each with a fresh run. */
export async function retryJob(jobId: string): Promise<{ job: ISeoAuditJob | null; retried: number; skipped: number }> {
  const job = await SeoAuditJob.findById(jobId);
  if (!job) return { job: null, retried: 0, skipped: 0 };
  const redo = job.items.filter((i) => i.status === 'failed' || i.status === 'cancelled');
  if (!redo.length) return { job, retried: 0, skipped: 0 };
  let retried = 0; let skipped = 0;
  for (const item of redo) {
    const old = item.runId ? await SeoAuditRun.findById(item.runId).lean() : null;
    const page = await SeoPage.findById(item.publicPageId).select('isActive seoAuditEnabled path pageType').lean();
    if (!page || !page.isActive || !page.seoAuditEnabled) { skipped++; continue; }
    const base = resolveBaseUrl(await getSettings());
    if (!base) { skipped++; continue; }
    try {
      const run = await SeoAuditRun.create({ publicPageId: item.publicPageId, url: old?.url || buildAuditUrl(base, page.path), pageType: page.pageType, triggerType: old?.triggerType || 'bulk', auditMode: old?.auditMode || job.mode, status: 'queued', createdBy: old?.createdBy, createdByName: old?.createdByName, jobId: job._id, verifyIssueIds: old?.verifyIssueIds || [] });
      await setItem(job._id as any, item._id as any, { status: 'queued', runId: run._id, attempts: 0, error: undefined, startedAt: undefined, finishedAt: undefined });
      await SeoPage.updateOne({ _id: item.publicPageId }, { $set: { auditStatus: 'queued' } });
      retried++;
    } catch (err: any) {
      if (!isDup(err)) throw err;
      skipped++;
    }
  }
  if (retried) await SeoAuditJob.updateOne({ _id: job._id }, { $set: { status: 'queued' }, $unset: { finishedAt: '', notifiedAt: '' } });
  return { job: await SeoAuditJob.findById(jobId), retried, skipped };
}

/** Pages a scope refers to: every active audit-enabled page, one category, or an explicit list. */
export async function pagesForScope(scope: { scope: 'all' | 'category' | 'pages'; category?: string; pageIds?: Array<string | mongoose.Types.ObjectId> }): Promise<mongoose.Types.ObjectId[]> {
  const filter: Record<string, any> = { isActive: true, seoAuditEnabled: true };
  if (scope.scope === 'category') filter.category = scope.category;
  if (scope.scope === 'pages') filter._id = { $in: (scope.pageIds || []).map((x) => new mongoose.Types.ObjectId(String(x))) };
  const rows = await SeoPage.find(filter).select('_id').lean();
  return rows.map((r) => r._id as mongoose.Types.ObjectId);
}

/** Start every schedule whose time has come. Advancing nextRunAt is one atomic update, so two instances cannot both fire it. */
export async function runDueSchedules(now = new Date()): Promise<number> {
  const due = await SeoAuditSchedule.find({ isEnabled: true, nextRunAt: { $lte: now } });
  let started = 0;
  for (const s of due) {
    const next = computeNextRun(s, now);
    const won = await SeoAuditSchedule.findOneAndUpdate({ _id: s._id, nextRunAt: s.nextRunAt, isEnabled: true }, { $set: { nextRunAt: next, lastRunAt: now }, $inc: { runCount: 1 } }, { returnDocument: 'after' });
    if (!won) continue;
    const ids = await pagesForScope({ scope: s.scope, category: s.category, pageIds: s.pageIds });
    if (!ids.length) continue;
    const res = await enqueueAudits({ pageIds: ids, mode: s.mode, trigger: 'scheduled', type: 'scheduled', scopeLabel: `Scheduled: ${s.name}`, scheduleId: s._id as any });
    if (res.job) { await SeoAuditSchedule.updateOne({ _id: s._id }, { $set: { lastJobId: res.job._id } }); started++; }
  }
  return started;
}
