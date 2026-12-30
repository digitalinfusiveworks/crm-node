import { test, describe, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import SeoAuditRun from '../src/models/SeoAuditRun';
import * as s3 from '../src/services/s3Service';
import SeoPage from '../src/models/SeoPage';
import SeoCheckResult from '../src/models/SeoCheckResult';
import { storeRunReport, reportKey, reportFileName, deleteRunReports } from '../src/services/seo/reportStore';
import { buildReportPdf } from '../src/services/seo/reportPdf';
import { getAuditReportFile } from '../src/controllers/seoPages';

describe('SEO audit reports in S3', () => {
  afterEach(() => { mock.restoreAll(); delete process.env.AWS_REGION; delete process.env.AWS_S3_BUCKET; });

  test('the key is namespaced for this app and unique per audit', () => {
    assert.equal(reportKey('p1', 'r1'), 'keywordsfly/seo-audit-reports/p1/r1.pdf');
    assert.notEqual(reportKey('p1', 'r1'), reportKey('p1', 'r2'));
  });

  test('the download name comes from the page path and the audit date', () => {
    assert.equal(reportFileName('/blog/crm-mistakes', new Date('2026-12-12T10:00:00Z')), 'seo-audit-blog-crm-mistakes-2026-12-12.pdf');
    assert.equal(reportFileName(undefined, undefined), 'seo-audit-page-report.pdf');
  });

  test('the report is a real PDF with the failures in it, and odd characters do not break it', async () => {
    const run = { _id: 'r1', score: 71, completedAt: new Date('2026-12-12T10:00:00Z'), modeUsed: 'html', templateVersion: 3, summary: { failed: 1, warnings: 0, passed: 1, manualReviews: 0 }, limitations: ['No sitemap'] };
    const results = [
      { name: 'Title tag', category: 'onpage', status: 'fail', severity: 'high', finding: 'Missing \u0939\u093f\u0928\u094d\u0926\u0940 title', recommendation: 'Add a title' },
      { name: 'HTTPS', category: 'technical', status: 'pass', severity: 'low' },
    ];
    const buf = await buildReportPdf({ run, page: { path: '/x', title: 'X' }, results });
    assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
    assert.ok(buf.length > 1000);
  });

  test('a report with hundreds of checks still builds (many pages)', async () => {
    const results = Array.from({ length: 400 }, (_, i) => ({ name: `Check ${i}`, category: 'onpage', status: i % 2 ? 'fail' : 'pass', severity: 'medium', finding: 'x'.repeat(300), recommendation: 'y'.repeat(300) }));
    const buf = await buildReportPdf({ run: { _id: 'r', summary: {} }, page: { path: '/big' }, results });
    assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  });

  test('it uploads one PDF file and records the key on the run', async () => {
    process.env.AWS_REGION = 'ap-south-1'; process.env.AWS_S3_BUCKET = 'b';
    const put: any[] = []; let upd: any = null;
    mock.method(s3 as any, 'putObject', async (o: any) => { put.push(o); });
    mock.method(SeoAuditRun as any, 'updateOne', async (f: any, u: any) => { upd = { f, u }; return {}; });
    const out = await storeRunReport({ _id: 'r1' }, { _id: 'p1', path: '/x' }, [{ name: 'A', category: 'onpage', status: 'fail', severity: 'low' }]);
    assert.equal(put.length, 1);
    assert.equal(put[0].key, 'keywordsfly/seo-audit-reports/p1/r1.pdf');
    assert.equal(put[0].contentType, 'application/pdf');
    assert.equal(put[0].body.subarray(0, 5).toString(), '%PDF-');
    assert.deepEqual(upd.f, { _id: 'r1' });
    assert.equal(upd.u.$set.report.key, put[0].key);
    assert.equal(out!.key, put[0].key);
  });

  test('without S3 configured it does nothing (local development)', async () => {
    const put = mock.method(s3 as any, 'putObject', async () => {});
    assert.equal(await storeRunReport({ _id: 'r1' }, { _id: 'p1' }, []), null);
    assert.equal(put.mock.callCount(), 0);
  });

  test('deleting reports never throws and says which could not be deleted', async () => {
    mock.method(s3 as any, 'deleteObject', async (k: string) => { if (k === 'bad') throw new Error('down'); });
    const out = await deleteRunReports([{ _id: 1, report: { key: 'ok' } }, { _id: 2, report: { key: 'bad' } }, { _id: 3 }]);
    assert.deepEqual(out, { deleted: [1, 3], failed: [2] });
  });

  function callReportFile(query: any = {}) {
    const out: any = { status: 200, body: null };
    const res: any = { status(c: number) { out.status = c; return res; }, json(b: any) { out.body = b; return res; } };
    return getAuditReportFile({ params: { pageId: '6b1825686ede166580ab7b9c', runId: '6b1825686ede166580ab7b9d' }, query } as any, res, (() => {}) as any).then(() => out);
  }
  const chain = (v: any) => { const c: any = { select: () => c, sort: () => c, lean: async () => v }; return c; };
  const completed = { _id: 'r1', status: 'completed', completedAt: new Date('2026-12-12T10:00:00Z'), summary: {} };

  test('opening a report whose PDF is already saved returns a link, inline when asked', async () => {
    mock.method(SeoAuditRun as any, 'findOne', () => chain({ ...completed, report: { key: 'keywordsfly/seo-audit-reports/p/r.pdf' } }));
    mock.method(SeoPage as any, 'findById', () => chain({ path: '/ai-brain', title: 'AI Brain' }));
    const seen: any[] = [];
    mock.method(s3 as any, 'getPresignedDownloadUrl', async (o: any) => { seen.push(o); return 'https://files.example/x'; });
    const view = await callReportFile({ inline: '1' }); const dl = await callReportFile();
    assert.equal(view.body.url, 'https://files.example/x');
    assert.equal(view.body.fileName, 'seo-audit-ai-brain-2026-12-12.pdf');
    assert.equal(seen[0].previewMimeType, 'application/pdf', 'inline view');
    assert.equal(seen[1].previewMimeType, undefined, 'download');
    assert.equal(seen[1].downloadFileName, 'seo-audit-ai-brain-2026-12-12.pdf');
  });

  test('an audit that has its results but no saved PDF gets one made on demand', async () => {
    process.env.AWS_REGION = 'ap-south-1'; process.env.AWS_S3_BUCKET = 'b';
    mock.method(SeoAuditRun as any, 'findOne', () => chain(completed));
    mock.method(SeoPage as any, 'findById', () => chain({ path: '/ai-brain', title: 'AI Brain' }));
    mock.method(SeoCheckResult as any, 'find', () => chain([{ name: 'Title', category: 'onpage', status: 'fail', severity: 'high' }]));
    const put: any[] = [];
    mock.method(s3 as any, 'putObject', async (o: any) => { put.push(o); });
    mock.method(SeoAuditRun as any, 'updateOne', async () => ({}));
    mock.method(s3 as any, 'getPresignedDownloadUrl', async () => 'https://files.example/new');
    const out = await callReportFile();
    assert.equal(put.length, 1); assert.match(put[0].key, /\.pdf$/);
    assert.equal(out.body.url, 'https://files.example/new');
  });

  test('purged or unfinished audits have no report, and missing storage says so', async () => {
    mock.method(SeoAuditRun as any, 'findOne', () => chain({ ...completed, detailsPurgedAt: new Date() }));
    assert.equal((await callReportFile()).status, 409);
    mock.restoreAll();
    mock.method(SeoAuditRun as any, 'findOne', () => chain({ _id: 'r', status: 'failed' }));
    mock.method(SeoPage as any, 'findById', () => chain({ path: '/x' }));
    assert.equal((await callReportFile()).status, 404);
    mock.restoreAll();
    mock.method(SeoAuditRun as any, 'findOne', () => chain(completed));
    mock.method(SeoPage as any, 'findById', () => chain({ path: '/x' }));
    assert.equal((await callReportFile()).status, 503, 'S3 not configured');
  });
});
