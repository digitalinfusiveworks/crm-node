import mongoose from 'mongoose';
import SeoAuditRun from '../../models/SeoAuditRun';
import SeoCheckResult from '../../models/SeoCheckResult';
import { deleteRunReports } from './reportStore';

/**
 * Only the newest few audits of a page keep their per-check results (one row per rule). Older audits keep the run
 * record — date, score, summary counts — but their check rows are deleted, which is what used to grow without limit.
 * People who want to keep an older report download it (CSV) while it is still one of the kept audits.
 */
export const DEFAULT_KEEP_DETAILED_RUNS = 5;

/** How many audits per page keep full results. SEO_KEEP_DETAILED_RUNS overrides the default (1–100). */
export function keepDetailedRuns(): number {
  const n = Number(process.env.SEO_KEEP_DETAILED_RUNS);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : DEFAULT_KEEP_DETAILED_RUNS;
}

export const detailsRemovedMessage = (keep = keepDetailedRuns()): string =>
  `Full results are kept for the last ${keep} audits of each page. This audit is older, so its individual checks were removed; its score and summary are still shown.`;

export interface PurgeResult { runs: number; rows: number; reports: number }

/**
 * After a page's audit finishes: delete the check rows AND the S3 report of every completed audit beyond the newest
 * `keep`, and mark those runs. Safe to repeat. The newest audit is never touched, so the page screen and the issue
 * workflow (which read the newest results) are unaffected. If S3 cannot be reached the database rows are still removed
 * (that is what limits storage); the run keeps its `report` pointer and the file is deleted on a later pass.
 */
export async function purgeOldRunDetails(pageId: mongoose.Types.ObjectId | string, keep = keepDetailedRuns()): Promise<PurgeResult> {
  const old = await SeoAuditRun.find({ publicPageId: pageId, status: 'completed', detailsPurgedAt: { $exists: false } })
    .sort({ createdAt: -1, _id: -1 }).skip(keep).select('_id report').lean();
  let runs = 0; let rows = 0; let reports = 0;
  if (old.length) {
    const ids = old.map((r: any) => r._id);
    const gone = await deleteRunReports(old as any[]);
    const del = await SeoCheckResult.deleteMany({ auditRunId: { $in: ids } });
    await SeoAuditRun.updateMany({ _id: { $in: ids } }, { $set: { detailsPurgedAt: new Date() } });
    if (gone.deleted.length) await SeoAuditRun.updateMany({ _id: { $in: gone.deleted } }, { $unset: { report: '' } });
    runs = ids.length; rows = del.deletedCount ?? 0; reports = (old as any[]).filter((r) => r.report?.key && gone.deleted.includes(r._id)).length;
  }
  // A report file whose deletion failed on an earlier pass: try again now.
  const leftover = await SeoAuditRun.find({ publicPageId: pageId, detailsPurgedAt: { $exists: true }, 'report.key': { $exists: true } }).select('_id report').lean();
  if (leftover.length) {
    const gone = await deleteRunReports(leftover as any[]);
    if (gone.deleted.length) { await SeoAuditRun.updateMany({ _id: { $in: gone.deleted } }, { $unset: { report: '' } }); reports += gone.deleted.length; }
  }
  return { runs, rows, reports };
}
