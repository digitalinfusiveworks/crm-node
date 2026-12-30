import mongoose from 'mongoose';
import SeoAuditRun from '../../models/SeoAuditRun';
import { deleteObject, getPresignedDownloadUrl, putObject, s3Configured } from '../s3Service';
import { buildReportPdf } from './reportPdf';

/**
 * Every finished audit also saves its full report to S3 as a PDF, so people can open or download it. The file lives exactly as long as the audit keeps its detailed results: when an audit
 * falls out of the newest 5 of its page, retention deletes the S3 file together with the check rows
 * (services/seo/retention.ts). Nothing here ever makes an audit fail — S3 trouble is logged and the audit stays valid.
 */
export const REPORT_URL_TTL_SECONDS = 10 * 60;

/** Same namespace the rest of this app uses in the shared bucket; one file per audit, so the key never needs guessing. */
export const reportKey = (pageId: unknown, runId: unknown): string => `keywordsfly/seo-audit-reports/${String(pageId)}/${String(runId)}.pdf`;

export const reportFileName = (pagePath: string | undefined, completedAt: Date | string | undefined, ext = 'pdf'): string => {
  const slug = String(pagePath || 'page').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'page';
  const day = completedAt ? new Date(completedAt).toISOString().slice(0, 10) : 'report';
  return `seo-audit-${slug}-${day}.${ext}`;
};

/** Save one audit's report to S3 and remember where. Returns null when S3 is not configured (e.g. local development). */
export async function storeRunReport(run: any, page: { _id: unknown; path?: string; title?: string }, results: any[]): Promise<{ key: string; bytes: number } | null> {
  if (!s3Configured()) return null;
  const key = reportKey(page._id, run._id);
  const body = await buildReportPdf({ run, page: { path: page.path, title: page.title }, results });
  await putObject({ key, body, contentType: 'application/pdf' });
  await SeoAuditRun.updateOne({ _id: run._id }, { $set: { report: { key, bytes: body.length, storedAt: new Date() } } });
  return { key, bytes: body.length };
}

/** Delete the S3 files of these runs. Never throws: a run whose file could not be deleted is reported as failed so it can be retried. */
export async function deleteRunReports(runs: Array<{ _id: any; report?: { key?: string } | null }>): Promise<{ deleted: any[]; failed: any[] }> {
  const deleted: any[] = []; const failed: any[] = [];
  for (const r of runs) {
    const key = r.report?.key;
    if (!key) { deleted.push(r._id); continue; } // nothing stored for this audit
    try { await deleteObject(key); deleted.push(r._id); } catch (err) { console.error('[seo/report] could not delete stored report', key, err); failed.push(r._id); }
  }
  return { deleted, failed };
}

/** A short-lived link to the stored report: opens in the browser (inline) or downloads under a readable name. */
export async function reportDownloadUrl(key: string, fileName: string, inline = false): Promise<string> {
  const mime = key.endsWith('.pdf') ? 'application/pdf' : 'application/json';
  return getPresignedDownloadUrl({ key, downloadFileName: fileName, previewMimeType: inline ? mime : undefined, expiresInSeconds: REPORT_URL_TTL_SECONDS });
}

export type { mongoose };
