import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import PDFDocument from 'pdfkit';
import type { FinancialReportExport } from './financialReports';

const margin = 36;
const fonts = resolve(process.cwd(), 'src/assets/fonts');
const regular = resolve(fonts, 'DejaVuSans.ttf');
const bold = resolve(fonts, 'DejaVuSans-Bold.ttf');

export function renderFinancialReportPdf(report: FinancialReportExport): Promise<Buffer> {
  return new Promise((resolveBuffer, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin, info: { Title: report.title } });
    const buffers: Buffer[] = [];
    doc.on('data', chunk => buffers.push(chunk));
    doc.once('end', () => resolveBuffer(Buffer.concat(buffers)));
    doc.once('error', reject);

    const regularFont = existsSync(regular) ? regular : 'Helvetica';
    const boldFont = existsSync(bold) ? bold : 'Helvetica-Bold';
    const contentWidth = doc.page.width - margin * 2;
    const bottom = doc.page.height - margin;
    const number = new Intl.NumberFormat('en', { maximumFractionDigits: 4 });
    function pageHeading() {
      doc.font(boldFont).fontSize(19).fillColor('#211833').text(report.title);
      doc.font(regularFont).fontSize(10).fillColor('#483d57').text(`${report.period} · ${report.currency}`);
      doc.moveDown();
    }
    pageHeading();

    for (const table of report.tables) {
      const width = contentWidth / table.header.length;
      const firstNumericColumn = table.firstNumericColumn ?? table.header.length;
      function writeRow(values: (string | number)[], y: number, height: number, heading: boolean) {
        if (heading) doc.rect(margin, y, contentWidth, height).fill('#eee8fb');
        doc.font(heading ? boldFont : regularFont).fontSize(9).fillColor('#211833');
        values.forEach((value, index) => {
          doc.text(typeof value === 'number' ? number.format(value) : value,
            margin + index * width + 6, y + 5, {
              width: width - 12, height: height - 8, ellipsis: true,
              align: index >= firstNumericColumn ? 'right' : 'left',
            });
        });
        doc.strokeColor('#e6e0ee').moveTo(margin, y + height).lineTo(margin + contentWidth, y + height).stroke();
        doc.x = margin;
        doc.y = y + height;
      }
      function tableHeading() {
        doc.font(boldFont).fontSize(12).fillColor('#211833').text(table.title);
        writeRow(table.header, doc.y + 4, 25, true);
      }

      if (doc.y + 90 > bottom) { doc.addPage(); pageHeading(); }
      tableHeading();
      if (!table.rows.length) {
        doc.font(regularFont).fontSize(9).text('No records for these filters.', margin + 6, doc.y + 8);
        doc.x = margin;
      }
      for (const row of table.rows) {
        doc.font(regularFont).fontSize(9);
        const textHeight = Math.max(...row.map(value => doc.heightOfString(
          typeof value === 'number' ? number.format(value) : value, { width: width - 12 },
        )));
        const height = Math.min(70, Math.max(24, textHeight + 12));
        if (doc.y + height > bottom) { doc.addPage(); pageHeading(); tableHeading(); }
        writeRow(row, doc.y, height, false);
      }
      doc.y += 17;
    }
    doc.end();
  });
}
