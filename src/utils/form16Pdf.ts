import PDFDocument from 'pdfkit';
import { Response } from 'express';

/**
 * Renders a simplified Form 16 (Part B — salary/tax summary) as a PDF,
 * same code-drawn pdfkit approach as utils/payslipPdf.ts. This is NOT a
 * government-format Form 16 (that has a prescribed layout with a TRACES
 * digital signature/acknowledgement number this codebase cannot produce);
 * it is a plain-language annual salary & tax certificate covering the same
 * figures, clearly labeled as such — spec §30 leaves the exact statutory
 * filing format as project convention.
 */

const BRAND = '#6d54f4';
const TEXT = '#1a1a2e';
const TEXT_MUTED = '#8b92a1';
const BORDER = '#e0ddf8';

function money(amount: number): string {
  return `Rs. ${amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface Form16PdfInput {
  companyName: string;
  employeeName: string;
  employeeCode?: string;
  panPlaceholder?: string; // this system doesn't collect PAN — left blank for the employee/employer to fill in
  financialYear: string;
  grossSalary: number;
  standardDeduction: number;
  totalDeductionsClaimed: number;
  taxableIncome: number;
  totalTaxDeducted: number;
  regime: 'old' | 'new';
  version: number;
}

export function streamForm16Pdf(res: Response, input: Form16PdfInput): Promise<void> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Form16-${input.financialYear}-${input.employeeCode || input.employeeName}.pdf"`);
    doc.pipe(res);
    doc.on('end', resolve);
    doc.on('error', reject);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const leftEdge = doc.page.margins.left;

    doc.rect(0, 0, doc.page.width, 6).fill(BRAND);
    doc.fillColor(TEXT).fontSize(18).font('Helvetica-Bold').text(input.companyName, leftEdge, 34);
    doc.fontSize(20).font('Helvetica-Bold').fillColor(BRAND).text('FORM 16 — SALARY & TAX CERTIFICATE', leftEdge, 60, { width: pageWidth });
    doc.fontSize(9).font('Helvetica').fillColor(TEXT_MUTED)
      .text(`Financial Year ${input.financialYear}  |  Regime: ${input.regime === 'old' ? 'Old' : 'New'}  |  Version ${input.version}`, leftEdge, 88);

    doc.moveTo(leftEdge, 110).lineTo(doc.page.width - doc.page.margins.right, 110).strokeColor(BORDER).stroke();
    doc.y = 126;

    doc.fillColor(TEXT).font('Helvetica-Bold').fontSize(12).text(input.employeeName);
    doc.font('Helvetica').fontSize(9).fillColor(TEXT_MUTED).text(input.employeeCode ? `Employee Code: ${input.employeeCode}` : '');
    doc.moveDown(1);

    const rows: [string, string][] = [
      ['Gross Salary Paid', money(input.grossSalary)],
      ['Standard Deduction', money(input.standardDeduction)],
      ['Deductions Claimed (80C/80D/etc.)', money(input.totalDeductionsClaimed)],
      ['Taxable Income', money(input.taxableIncome)],
      ['Total Tax Deducted at Source (TDS)', money(input.totalTaxDeducted)],
    ];
    doc.font('Helvetica').fontSize(10).fillColor(TEXT);
    for (const [label, value] of rows) {
      const y = doc.y;
      doc.text(label, leftEdge, y, { width: pageWidth * 0.6 });
      doc.font('Helvetica-Bold').text(value, leftEdge + pageWidth * 0.6, y, { width: pageWidth * 0.4, align: 'right' });
      doc.font('Helvetica');
      doc.moveDown(0.8);
    }

    doc.moveDown(1);
    doc.font('Helvetica-Oblique').fontSize(8).fillColor(TEXT_MUTED).text(
      'This is a system-generated salary & tax summary, not a government-format TRACES Form 16. PAN, TAN and digital signature are not populated by this system.',
      leftEdge, doc.y, { width: pageWidth }
    );

    doc.end();
  });
}
