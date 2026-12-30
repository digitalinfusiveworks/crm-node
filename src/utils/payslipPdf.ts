import PDFDocument from 'pdfkit';
import { Response } from 'express';

/**
 * Renders a Payslip snapshot straight to the response — same code-drawn
 * pdfkit approach and brand palette as `streamCommercialDocumentPdf`
 * (Quotation/Invoice), deliberately not reusing that function directly
 * since a payslip's layout (earnings/deductions two-column + YTD block)
 * doesn't fit the line-item-table shape that helper assumes.
 *
 * Never touches the database — the caller passes an already-resolved
 * snapshot (see models/Payslip.ts), so the same Payslip document always
 * renders byte-identical PDFs.
 */

const BRAND = '#6d54f4';
const BRAND_LIGHT = '#f0eeff';
const BRAND_LIGHTER = '#faf9ff';
const TEXT = '#1a1a2e';
const TEXT_MUTED = '#8b92a1';
const BORDER = '#e0ddf8';

function money(currency: string, amount: number): string {
  const prefix = currency === 'INR' ? 'Rs. ' : currency === 'USD' ? '$' : currency === 'EUR' ? 'EUR ' : currency === 'GBP' ? 'GBP ' : `${currency} `;
  const locale = currency === 'INR' ? 'en-IN' : 'en-US';
  return `${prefix}${amount.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface PayslipPdfLineItem { code: string; name: string; amount: number }

export interface PayslipPdfInput {
  companyName: string;
  companyAddress?: string;

  payslipNumber: string;
  period: string; // "YYYY-MM"
  payDate?: Date | null;

  employeeName: string;
  employeeCode?: string;
  designation?: string;
  department?: string;

  currency: string;
  attendanceSummary: { workingDays: number; presentDays: number; paidLeaveDays: number; lopDays: number };

  earnings: PayslipPdfLineItem[];
  deductions: PayslipPdfLineItem[];
  employerContributions: PayslipPdfLineItem[];
  grossPay: number;
  totalDeductions: number;
  netPay: number;

  ytd: { grossYTD: number; deductionsYTD: number; netYTD: number };

  version: number;
  statusNote?: string; // e.g. "This is a regenerated payslip (v2)."
}

export function streamPayslipPdf(res: Response, input: PayslipPdfInput): Promise<void> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${input.payslipNumber}.pdf"`);

    doc.pipe(res);
    doc.on('end', resolve);
    doc.on('error', reject);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const leftEdge = doc.page.margins.left;
    const rightEdge = doc.page.width - doc.page.margins.right;

    doc.rect(0, 0, doc.page.width, 6).fill(BRAND);
    doc.fillColor(TEXT);

    doc.fontSize(18).font('Helvetica-Bold').text(input.companyName, leftEdge, 34);
    if (input.companyAddress) doc.fontSize(9).font('Helvetica').fillColor(TEXT_MUTED).text(input.companyAddress, leftEdge);

    doc.fontSize(20).font('Helvetica-Bold').fillColor(BRAND).text('PAYSLIP', leftEdge, 36, { width: pageWidth, align: 'right' });
    doc.fontSize(9).font('Helvetica').fillColor(TEXT_MUTED).text(`${input.payslipNumber}  |  ${input.period}`, { width: pageWidth, align: 'right' });
    if (input.version > 1) {
      doc.fontSize(8).fillColor('#b45309').text(`Regenerated (v${input.version})`, { width: pageWidth, align: 'right' });
    }

    doc.moveTo(leftEdge, 108).lineTo(rightEdge, 108).strokeColor(BORDER).lineWidth(1).stroke();
    doc.y = 122;

    // Employee + attendance summary panel
    const infoTop = doc.y;
    doc.roundedRect(leftEdge, infoTop, pageWidth, 92, 8).fill(BRAND_LIGHTER);
    doc.fillColor(TEXT).font('Helvetica-Bold').fontSize(12).text(input.employeeName, leftEdge + 18, infoTop + 16);
    doc.font('Helvetica').fontSize(9).fillColor(TEXT_MUTED);
    const meta = [input.employeeCode, input.designation, input.department].filter(Boolean).join('  |  ');
    if (meta) doc.text(meta, leftEdge + 18, infoTop + 34);
    if (input.payDate) doc.text(`Pay Date: ${new Date(input.payDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`, leftEdge + 18, infoTop + 48);

    const att = input.attendanceSummary;
    const attX = leftEdge + pageWidth * 0.55;
    const attCells = [
      ['Working Days', att.workingDays], ['Present', att.presentDays],
      ['Paid Leave', att.paidLeaveDays], ['LOP Days', att.lopDays],
    ] as const;
    attCells.forEach(([label, value], i) => {
      const cx = attX + (i % 2) * 110;
      const cy = infoTop + 16 + Math.floor(i / 2) * 30;
      doc.fontSize(8).fillColor(TEXT_MUTED).text(String(label).toUpperCase(), cx, cy);
      doc.fontSize(11).font('Helvetica-Bold').fillColor(TEXT).text(String(value), cx, cy + 11);
      doc.font('Helvetica');
    });

    doc.y = infoTop + 92 + 20;
    doc.fillColor(TEXT);

    // Two-column earnings / deductions table
    const colWidth = (pageWidth - 20) / 2;
    const earnX = leftEdge;
    const dedX = leftEdge + colWidth + 20;
    const tableTop = doc.y;

    function drawColumn(x: number, title: string, rows: PayslipPdfLineItem[], total: number, totalLabel: string): number {
      doc.roundedRect(x, tableTop, colWidth, 22, 5).fill(BRAND_LIGHT);
      doc.fillColor(BRAND).font('Helvetica-Bold').fontSize(9).text(title.toUpperCase(), x + 10, tableTop + 6);
      let y = tableTop + 30;
      doc.font('Helvetica').fontSize(9.5).fillColor(TEXT);
      if (!rows.length) {
        doc.fillColor(TEXT_MUTED).text('None', x + 10, y);
        y += 16;
      }
      for (const row of rows) {
        doc.fillColor(TEXT).text(row.name, x + 10, y, { width: colWidth - 100 });
        doc.text(money(input.currency, row.amount), x + colWidth - 90, y, { width: 80, align: 'right' });
        y += 18;
      }
      y += 4;
      doc.moveTo(x, y).lineTo(x + colWidth, y).strokeColor(BORDER).lineWidth(1).stroke();
      y += 8;
      doc.font('Helvetica-Bold').fontSize(10).fillColor(TEXT);
      doc.text(totalLabel, x + 10, y, { width: colWidth - 100 });
      doc.text(money(input.currency, total), x + colWidth - 90, y, { width: 80, align: 'right' });
      return y + 24;
    }

    const earnBottom = drawColumn(earnX, 'Earnings', input.earnings, input.grossPay, 'Gross Earnings');
    const dedBottom = drawColumn(dedX, 'Deductions', input.deductions, input.totalDeductions, 'Total Deductions');
    doc.y = Math.max(earnBottom, dedBottom);

    if (input.employerContributions.length) {
      doc.moveDown(0.5);
      doc.font('Helvetica-Bold').fontSize(9).fillColor(TEXT_MUTED).text('EMPLOYER CONTRIBUTIONS (not part of net pay)', leftEdge, doc.y);
      doc.font('Helvetica').fontSize(9).fillColor(TEXT);
      for (const c of input.employerContributions) {
        doc.text(`${c.name}: ${money(input.currency, c.amount)}`, leftEdge, doc.y + 4);
      }
      doc.moveDown(0.5);
    }

    // Net pay banner
    doc.moveDown(1);
    const netY = doc.y;
    doc.roundedRect(leftEdge, netY, pageWidth, 44, 8).fill(BRAND);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(13).text('NET PAY', leftEdge + 18, netY + 14);
    doc.fontSize(16).text(money(input.currency, input.netPay), leftEdge, netY + 12, { width: pageWidth - 18, align: 'right' });
    doc.fillColor(TEXT);
    doc.y = netY + 44 + 20;

    // YTD summary
    doc.font('Helvetica-Bold').fontSize(9).fillColor(TEXT_MUTED).text('YEAR-TO-DATE SUMMARY', leftEdge, doc.y);
    doc.font('Helvetica').fontSize(9.5).fillColor(TEXT);
    doc.text(
      `Gross: ${money(input.currency, input.ytd.grossYTD)}   |   Deductions: ${money(input.currency, input.ytd.deductionsYTD)}   |   Net: ${money(input.currency, input.ytd.netYTD)}`,
      leftEdge, doc.y + 4
    );

    if (input.statusNote) {
      doc.moveDown(1.5);
      doc.font('Helvetica-Oblique').fontSize(8.5).fillColor(TEXT_MUTED).text(input.statusNote, leftEdge, doc.y, { width: pageWidth });
    }

    const footerY = doc.page.height - doc.page.margins.bottom - 24;
    doc.moveTo(leftEdge, footerY).lineTo(rightEdge, footerY).strokeColor(BORDER).lineWidth(0.5).stroke();
    doc.font('Helvetica').fontSize(7.5).fillColor(TEXT_MUTED)
      .text('This is a system-generated payslip and does not require a signature.', leftEdge, footerY + 8, { width: pageWidth, align: 'center' });

    doc.end();
  });
}
