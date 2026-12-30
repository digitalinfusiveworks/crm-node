import PDFDocument from 'pdfkit';
import { CATEGORY_LABELS } from './constants';

/**
 * The readable report of one audit, as a PDF: what was audited, the score, and every check grouped by outcome
 * (failed first). Built from the audit record and its check rows, so the same report can be made again for any
 * audit that still has its results. Uses the built-in PDF fonts, which only cover Latin text; anything else is
 * replaced with "?" rather than breaking the file.
 */
const safe = (v: unknown, max = 600): string => {
  let s = String(v ?? '').replace(/\r?\n+/g, ' ').replace(/[^\x20-\x7e -ÿ]/g, '?').trim();
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  return s;
};
const fmtDate = (d: unknown): string => { const t = d ? new Date(d as any) : null; return t && !Number.isNaN(t.getTime()) ? t.toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '-'; };

const GROUPS: Array<{ status: string; title: string; detail: boolean }> = [
  { status: 'fail', title: 'Failed checks', detail: true },
  { status: 'warning', title: 'Warnings', detail: true },
  { status: 'manual_review', title: 'Needs a person to review', detail: false },
  { status: 'not_checked', title: 'Could not be checked', detail: false },
  { status: 'pass', title: 'Passed', detail: false },
];
const SEV_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export function buildReportPdf(args: { run: any; page: { path?: string; title?: string }; results: any[] }): Promise<Buffer> {
  const { run, page } = args;
  const results = args.results.map((r) => (r && typeof r.toObject === 'function' ? r.toObject() : r));
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 44, info: { Title: `SEO audit - ${safe(page.path, 80)}`, Author: 'KeywordsFly' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const W = doc.page.width - 88;
    const ensure = (h: number) => { if (doc.y + h > doc.page.height - 56) doc.addPage(); };

    doc.font('Helvetica-Bold').fontSize(18).fillColor('#111').text('SEO audit report', { width: W });
    doc.moveDown(0.2).font('Helvetica').fontSize(11).fillColor('#444').text(safe(page.title || page.path, 120), { width: W });
    doc.fontSize(9).fillColor('#666').text(`${safe(page.path, 120)}  ·  ${safe(run.finalUrl || run.url, 160)}`, { width: W });
    doc.moveDown(0.6);

    const s = run.summary || {};
    const facts: Array<[string, string]> = [
      ['Audited', fmtDate(run.completedAt || run.createdAt)], ['Score', run.score == null ? '-' : `${run.score} / 100`],
      ['Mode', safe(run.modeUsed || run.auditMode, 20)], ['Checklist version', run.templateVersion != null ? `v${run.templateVersion}` : '-'],
      ['Failed', String(s.failed ?? 0)], ['Warnings', String(s.warnings ?? 0)], ['Passed', String(s.passed ?? 0)], ['Manual review', String(s.manualReviews ?? 0)],
    ];
    for (const [k, v] of facts) { doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#333').text(`${k}: `, { continued: true }).font('Helvetica').fillColor('#111').text(v); }

    if ((run.limitations || []).length) {
      doc.moveDown(0.6).font('Helvetica-Bold').fontSize(11).fillColor('#8a5a00').text('What this audit could not establish');
      for (const l of run.limitations) doc.font('Helvetica').fontSize(9.5).fillColor('#444').text(`• ${safe(l, 300)}`, { width: W });
    }

    for (const g of GROUPS) {
      const rows = results.filter((r) => r.status === g.status).sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9) || String(a.name).localeCompare(String(b.name)));
      if (!rows.length) continue;
      ensure(60);
      doc.moveDown(0.9).font('Helvetica-Bold').fontSize(13).fillColor('#111').text(`${g.title} (${rows.length})`, { width: W });
      doc.moveTo(doc.x, doc.y + 2).lineTo(doc.x + W, doc.y + 2).strokeColor('#ccc').lineWidth(0.5).stroke(); doc.moveDown(0.4);
      for (const r of rows) {
        if (!g.detail) { ensure(14); doc.font('Helvetica').fontSize(9.5).fillColor('#333').text(`• ${safe(r.name, 140)}  (${safe(CATEGORY_LABELS[r.category as keyof typeof CATEGORY_LABELS] || r.category, 40)})`, { width: W }); continue; }
        ensure(70);
        doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#111').text(safe(r.name, 140), { width: W });
        doc.font('Helvetica').fontSize(8.5).fillColor('#777').text(`${safe(CATEGORY_LABELS[r.category as keyof typeof CATEGORY_LABELS] || r.category, 40)}  ·  ${safe(r.severity, 10)} severity`, { width: W });
        if (r.finding) doc.fontSize(9.5).fillColor('#333').text(`Finding: ${safe(r.finding)}`, { width: W });
        if (r.actualValue || r.expectedValue) doc.fontSize(9).fillColor('#555').text(`Found: ${safe(r.actualValue, 200) || '-'}   Expected: ${safe(r.expectedValue, 200) || '-'}`, { width: W });
        if (r.recommendation) doc.fontSize(9.5).fillColor('#0b5a2a').text(`How to fix: ${safe(r.recommendation)}`, { width: W });
        doc.moveDown(0.5);
      }
    }

    doc.end();
  });
}
