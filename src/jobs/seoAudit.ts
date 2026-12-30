import SeoAuditRun from '../models/SeoAuditRun';
import SeoIssue from '../models/SeoIssue';
import SeoPage from '../models/SeoPage';
import SeoAuditJob from '../models/SeoAuditJob';
import SeoAuditSchedule from '../models/SeoAuditSchedule';
import SeoChecklistRule from '../models/SeoChecklistRule';
import SeoChecklistTemplate from '../models/SeoChecklistTemplate';
import { getSettings } from '../services/seo/settings';
import { recoverStaleItems, runDueSchedules, runWorkerTick } from '../services/seo/queue';
import { notifyDueIssues } from '../services/seo/issues';
import { ensureDefaultTemplate } from '../services/seo/templates';
import { OPEN_ISSUE_STATUSES } from '../services/seo/constants';

/**
 * Background work for the SEO audit module:
 *   - audit worker   every few seconds: claims queued audits (atomic, safe with several instances) and runs them
 *   - schedules      every minute: starts schedules whose time has come
 *   - recovery       every few minutes: re-queues audits whose worker died
 *   - reminders      hourly: due-soon / overdue issue notifications
 * Switch off on an instance with SEO_AUDIT_WORKER_DISABLED=true. Never runs under test. Timers are unref'd.
 */
const POLL_MS = Number(process.env.SEO_AUDIT_POLL_SECONDS || 3) * 1000;

/**
 * Build the indexes that make duplicates impossible: one active audit per page, one open issue per page and rule.
 * Both are "partial" unique indexes with a plain true/false condition (isActive / isOpen), which every MongoDB version
 * accepts — an earlier version used "status is one of …", which older servers refuse.
 * Also tidies records written before those flags existed, and removes the old index definitions so they cannot clash.
 */
export async function ensureSeoIndexes(): Promise<void> {
  const log = (what: string) => (err: unknown) => console.error(`[seoAudit] ${what} failed`, err);
  // 1) Records from before the flags existed: derive them from status (flagged-active first, everything else second).
  await SeoAuditRun.updateMany({ isActive: { $exists: false }, status: { $in: ['queued', 'running'] } }, { $set: { isActive: true } }).catch(log('run flag backfill'));
  await SeoAuditRun.updateMany({ isActive: { $exists: false } }, { $set: { isActive: false } }).catch(log('run flag backfill'));
  await SeoIssue.updateMany({ isOpen: { $exists: false }, status: { $in: OPEN_ISSUE_STATUSES } }, { $set: { isOpen: true } }).catch(log('issue flag backfill'));
  await SeoIssue.updateMany({ isOpen: { $exists: false } }, { $set: { isOpen: false } }).catch(log('issue flag backfill'));
  // 2) The previous index definitions (only exist on servers that accepted them). Not needed any more; harmless to drop.
  await SeoAuditRun.collection.dropIndex('one_active_run_per_page').catch(() => undefined);
  await SeoIssue.collection.dropIndex('one_open_issue_per_page_rule').catch(() => undefined);
  // 3) Create everything the schemas declare.
  for (const m of [SeoAuditRun, SeoIssue, SeoPage, SeoAuditJob, SeoAuditSchedule, SeoChecklistRule, SeoChecklistTemplate]) {
    await (m as any).createIndexes().catch((err: unknown) => console.error(`[seoAudit] index build failed for ${m.modelName}`, err));
  }
}

export function startSeoAuditJobs(): void {
  if (process.env.SEO_AUDIT_WORKER_DISABLED === 'true' || process.env.NODE_ENV === 'test') return;

  let busy = false;
  const guard = (name: string, fn: () => Promise<unknown>) => async () => {
    try { await fn(); } catch (err) { console.error(`[seoAudit] ${name} failed`, err); }
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const s = await getSettings();
      let ran = 0;
      do { ran = await runWorkerTick(s.concurrency); } while (ran > 0); // keep going while there is work
    } catch (err) { console.error('[seoAudit] worker tick failed', err); }
    finally { busy = false; }
  };

  ensureSeoIndexes()
    .then(() => ensureDefaultTemplate())
    .then(() => recoverStaleItems())
    .catch((err) => console.error('[seoAudit] startup failed', err));

  const timers = [
    setInterval(tick, POLL_MS),
    setInterval(guard('schedules', () => runDueSchedules()), 60_000),
    setInterval(guard('recovery', () => recoverStaleItems()), 3 * 60_000),
    setInterval(guard('reminders', async () => { const s = await getSettings(); await notifyDueIssues(s.dueSoonHours); }), 60 * 60_000),
  ];
  timers.forEach((t) => t.unref?.());
  console.log('[seoAudit] audit worker started');
}
