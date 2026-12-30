import PDFDocument from 'pdfkit';
import { Response } from 'express';
import path from 'path';
import fs from 'fs';

/**
 * One shared PDF template for both Quotation and Invoice documents (spec
 * §14 "Use a consistent document template across quotation and invoice").
 * Deliberately code-drawn with pdfkit rather than an HTML-render pipeline —
 * no headless browser dependency, keeps the backend lightweight.
 *
 * This is a pure rendering function: it takes already-computed numbers
 * (from quotationMath.ts) and company/client info the caller resolved, and
 * streams a PDF directly to the response. It does not touch the database.
 */

export interface PdfCompanyInfo {
  name: string;
  address?: string;
  email?: string;
  phone?: string;
  gstin?: string;
}

export interface PdfClientInfo {
  name: string;
  contactName?: string;
  email?: string;
  address?: string;
}

export interface PdfLineItem {
  name: string;
  description?: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  discountAmount: number;
  taxAmount: number;
  lineTotal: number;
}

export interface PdfSignature {
  signerName: string;
  signerEmail?: string;
  signedAt: Date;
}

export interface PdfDocumentInput {
  docType: 'Quotation' | 'Invoice';
  docNumber: string;
  docDate: Date;
  secondaryDateLabel: string; // "Valid Until" for a quotation, "Due Date" for an invoice
  secondaryDate: Date;

  company: PdfCompanyInfo;
  client: PdfClientInfo;

  items: PdfLineItem[];

  currency: string;
  subtotal: number;
  totalDiscount: number;
  totalTax: number;
  grandTotal: number;

  // Invoice-only — omit for a quotation.
  amountPaid?: number;
  amountDue?: number;

  // Rendered as a proper signature block at the bottom of the document
  // (cursive name, underline, signer + date) — NOT the same as statusNote.
  signature?: PdfSignature;

  // e.g. "Accepted — awaiting signature", "This quotation was rejected" —
  // a short italic status line, shown when there is no signature to render.
  statusNote?: string;
  referenceNote?: string; // e.g. "Reference Quotation: QT-2026-0001" on an invoice

  notes?: string;
  taxWording?: string[];
  terms?: string;
}

// Brand palette — matches the frontend's dashboard styling exactly.
const BRAND = '#6d54f4';
const BRAND_DARK = '#4a3ab8';
const BRAND_LIGHT = '#f0eeff';
const BRAND_LIGHTER = '#faf9ff';
const TEXT = '#1a1a2e';
const TEXT_MUTED = '#8b92a1';
const BORDER = '#e0ddf8';

// pdfkit's standard (non-embedded) fonts only support WinAnsi/CP1252 glyphs —
// Rupee sign has no glyph there and silently renders blank. Using "Rs." for
// INR (rather than embedding a custom font just for one symbol) keeps this
// dependency-free; dollar/pound are in WinAnsi so those render fine as-is.
function money(currency: string, amount: number): string {
  const prefix = currency === 'INR' ? 'Rs. ' : currency === 'USD' ? '$' : currency === 'EUR' ? 'EUR ' : currency === 'GBP' ? 'GBP ' : `${currency} `;
  const locale = currency === 'INR' ? 'en-IN' : 'en-US';
  const formatted = amount.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${prefix}${formatted}`;
}

function formatDate(d: Date): string {
  return new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

// Signature font is bundled as a real TTF (converted from @fontsource/dancing-script's
// WOFF2 — see src/assets/fonts/) rather than relying on any system font, so the
// signature renders identically on every machine this runs on. Resolved relative to
// process.cwd() since both `npm run dev` (ts-node) and `npm start` (node dist/index.js)
// are invoked from the project root.
const SIGNATURE_FONT_PATH = path.join(process.cwd(), 'src', 'assets', 'fonts', 'DancingScript-Bold.ttf');
let signatureFontAvailable: boolean | null = null;

function registerSignatureFont(doc: PDFKit.PDFDocument): boolean {
  if (signatureFontAvailable === null) {
    signatureFontAvailable = fs.existsSync(SIGNATURE_FONT_PATH);
  }
  if (!signatureFontAvailable) return false;
  try {
    doc.registerFont('Signature', SIGNATURE_FONT_PATH);
    return true;
  } catch {
    signatureFontAvailable = false;
    return false;
  }
}

/**
 * Streams the PDF straight to `res`. Caller is responsible for setting the
 * response status beforehand; this function sets Content-Type/Disposition
 * and pipes the document, and resolves once the stream has finished
 * writing (so the caller can safely return after awaiting it).
 */
export function streamCommercialDocumentPdf(res: Response, input: PdfDocumentInput): Promise<void> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const hasSignatureFont = registerSignatureFont(doc);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${input.docNumber}.pdf"`);

    doc.pipe(res);
    doc.on('end', resolve);
    doc.on('error', reject);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const leftEdge = doc.page.margins.left;
    const rightEdge = doc.page.width - doc.page.margins.right;

    doc.rect(0, 0, doc.page.width, 6).fill(BRAND);
    doc.fillColor(TEXT);

    doc.fontSize(20).font('Helvetica-Bold').fillColor(TEXT).text(input.company.name, leftEdge, 34);
    doc.fontSize(9).font('Helvetica').fillColor(TEXT_MUTED);
    if (input.company.address) doc.text(input.company.address, leftEdge);
    const contactLine = [input.company.email, input.company.phone].filter(Boolean).join('   |   ');
    if (contactLine) doc.text(contactLine, leftEdge);
    if (input.company.gstin) doc.text(`GSTIN: ${input.company.gstin}`, leftEdge);

    doc.fontSize(22).font('Helvetica-Bold').fillColor(BRAND).text(input.docType.toUpperCase(), leftEdge, 36, { width: pageWidth, align: 'right' });
    doc.fontSize(10).font('Helvetica').fillColor(TEXT_MUTED).text(input.docNumber, { width: pageWidth, align: 'right' });

    doc.moveTo(leftEdge, 108).lineTo(rightEdge, 108).strokeColor(BORDER).lineWidth(1).stroke();
    doc.y = 122;

    const infoTop = doc.y;
    const infoHeight = input.referenceNote ? 96 : 78;
    doc.roundedRect(leftEdge, infoTop, pageWidth, infoHeight, 8).fill(BRAND_LIGHTER);

    const infoPadX = 18;
    doc.fillColor(TEXT_MUTED).fontSize(9).font('Helvetica-Bold').text('BILL TO', leftEdge + infoPadX, infoTop + 16);
    doc.fillColor(TEXT).font('Helvetica-Bold').fontSize(11).text(input.client.name, leftEdge + infoPadX, infoTop + 30);
    doc.fillColor(TEXT_MUTED).font('Helvetica').fontSize(9);
    let clientY = infoTop + 46;
    if (input.client.contactName) { doc.text(input.client.contactName, leftEdge + infoPadX, clientY, { width: 250 }); clientY = doc.y; }
    if (input.client.address) { doc.text(input.client.address, leftEdge + infoPadX, clientY, { width: 250 }); clientY = doc.y; }
    if (input.client.email) { doc.text(input.client.email, leftEdge + infoPadX, clientY, { width: 250 }); }

    const datesX = leftEdge + pageWidth * 0.55;
    doc.fillColor(TEXT_MUTED).font('Helvetica-Bold').fontSize(9).text(`${input.docType.toUpperCase()} DATE`, datesX, infoTop + 16);
    doc.fillColor(TEXT).font('Helvetica').fontSize(10.5).text(formatDate(input.docDate), datesX, infoTop + 29);
    doc.fillColor(TEXT_MUTED).font('Helvetica-Bold').fontSize(9).text(input.secondaryDateLabel.toUpperCase(), datesX, infoTop + 47);
    doc.fillColor(TEXT).font('Helvetica').fontSize(10.5).text(formatDate(input.secondaryDate), datesX, infoTop + 60);

    if (input.referenceNote) {
      doc.fillColor(TEXT_MUTED).font('Helvetica-Bold').fontSize(8).text('REFERENCE', datesX, infoTop + 78);
      doc.fillColor(TEXT).font('Helvetica').fontSize(9).text(input.referenceNote, datesX, infoTop + 89, { width: rightEdge - infoPadX - datesX });
    }

    doc.y = infoTop + infoHeight + 20;
    doc.fillColor(TEXT);

    const nameW = 200, qtyW = 45, priceW = 68, discW = 52, taxW = 52;
    const totalW = pageWidth - (nameW + qtyW + priceW + discW + taxW);
    const col = {
      name: leftEdge,
      qty: leftEdge + nameW,
      price: leftEdge + nameW + qtyW,
      discount: leftEdge + nameW + qtyW + priceW,
      tax: leftEdge + nameW + qtyW + priceW + discW,
      total: leftEdge + nameW + qtyW + priceW + discW + taxW,
    };
    const colWidth = { name: nameW, qty: qtyW, price: priceW, discount: discW, tax: taxW, total: totalW };

    function drawTableHeader(y: number): number {
      doc.roundedRect(leftEdge, y, pageWidth, 26, 5).fill(BRAND_LIGHT);
      doc.fillColor(BRAND_DARK).fontSize(8.5).font('Helvetica-Bold');
      doc.text('ITEM', col.name + 10, y + 9);
      doc.text('QTY', col.qty, y + 9, { width: colWidth.qty, align: 'right' });
      doc.text('PRICE', col.price, y + 9, { width: colWidth.price, align: 'right' });
      doc.text('DISC.', col.discount, y + 9, { width: colWidth.discount, align: 'right' });
      doc.text('TAX', col.tax, y + 9, { width: colWidth.tax, align: 'right' });
      doc.text('TOTAL', col.total, y + 9, { width: colWidth.total - 10, align: 'right' });
      doc.fillColor(TEXT);
      return y + 26 + 10;
    }

    let rowY = drawTableHeader(doc.y);
    doc.font('Helvetica').fontSize(9);

    for (const item of input.items) {
      const nameHeight = doc.heightOfString(item.name, { width: colWidth.name - 10 });
      const descHeight = item.description ? doc.heightOfString(item.description, { width: colWidth.name - 10 }) : 0;

      if (rowY + nameHeight + descHeight + 10 > doc.page.height - doc.page.margins.bottom - 120) {
        doc.addPage();
        doc.rect(0, 0, doc.page.width, 6).fill(BRAND);
        doc.fillColor(TEXT);
        rowY = drawTableHeader(doc.page.margins.top);
      }

      const rowTextY = rowY;
      doc.font('Helvetica-Bold').fontSize(9).fillColor(TEXT).text(item.name, col.name + 10, rowTextY, { width: colWidth.name - 10 });
      let nameBlockBottom = doc.y;
      if (item.description) {
        doc.font('Helvetica').fontSize(8).fillColor(TEXT_MUTED).text(item.description, col.name + 10, doc.y, { width: colWidth.name - 10 });
        nameBlockBottom = doc.y;
      }

      doc.font('Helvetica').fontSize(9).fillColor(TEXT);
      doc.text(`${item.quantity} ${item.unit}`, col.qty, rowTextY, { width: colWidth.qty, align: 'right' });
      doc.text(money(input.currency, item.unitPrice), col.price, rowTextY, { width: colWidth.price, align: 'right' });
      doc.fillColor(TEXT_MUTED).text(item.discountAmount ? money(input.currency, item.discountAmount) : '-', col.discount, rowTextY, { width: colWidth.discount, align: 'right' });
      doc.text(item.taxAmount ? money(input.currency, item.taxAmount) : '-', col.tax, rowTextY, { width: colWidth.tax, align: 'right' });
      doc.font('Helvetica-Bold').fillColor(TEXT).text(money(input.currency, item.lineTotal), col.total, rowTextY, { width: colWidth.total - 10, align: 'right' });

      rowY = Math.max(nameBlockBottom, doc.y) + 8;
      doc.moveTo(leftEdge, rowY).lineTo(rightEdge, rowY).strokeColor('#f0eeff').lineWidth(1).stroke();
      rowY += 8;
      doc.y = rowY;
    }

    doc.y = rowY + 6;

    const totalsBoxWidth = 240;
    const totalsBoxX = rightEdge - totalsBoxWidth;
    const totalsLabelWidth = 110;
    const totalsValueX = totalsBoxX + 16 + totalsLabelWidth;
    const totalsValueWidth = totalsBoxX + totalsBoxWidth - 16 - totalsValueX;

    const totalsLines: { label: string; value: string; bold?: boolean; accent?: boolean }[] = [
      { label: 'Subtotal', value: money(input.currency, input.subtotal) },
    ];
    if (input.totalDiscount > 0) totalsLines.push({ label: 'Discount', value: `-${money(input.currency, input.totalDiscount)}` });
    totalsLines.push({ label: 'Tax', value: money(input.currency, input.totalTax) });
    totalsLines.push({ label: 'Grand Total', value: money(input.currency, input.grandTotal), bold: true, accent: true });
    if (input.amountPaid !== undefined) {
      totalsLines.push({ label: 'Amount Paid', value: money(input.currency, input.amountPaid) });
      totalsLines.push({ label: 'Amount Due', value: money(input.currency, input.amountDue ?? 0), bold: true, accent: true });
    }

    const lineHeight = 20;
    const totalsBoxHeight = totalsLines.length * lineHeight + 24;
    if (doc.y + totalsBoxHeight > doc.page.height - doc.page.margins.bottom - 40) {
      doc.addPage();
      doc.rect(0, 0, doc.page.width, 6).fill(BRAND);
      doc.y = doc.page.margins.top;
    }

    const totalsBoxY = doc.y;
    doc.roundedRect(totalsBoxX, totalsBoxY, totalsBoxWidth, totalsBoxHeight, 8).fill(BRAND_LIGHTER);

    let ty = totalsBoxY + 14;
    for (const line of totalsLines) {
      doc.font(line.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(line.bold ? 12 : 10);
      doc.fillColor(line.accent ? BRAND_DARK : line.bold ? TEXT : TEXT_MUTED);
      doc.text(line.label, totalsBoxX + 16, ty, { width: totalsLabelWidth });
      doc.text(line.value, totalsValueX, ty, { width: totalsValueWidth, align: 'right' });
      ty += lineHeight;
    }
    doc.fillColor(TEXT);
    doc.y = totalsBoxY + totalsBoxHeight + 24;

    // Reserve room for the footer (drawn last, at a fixed position near the
    // bottom of every page) so nothing above it is drawn so close that it
    // visually collides with the footer separator line.
    const FOOTER_RESERVE = 50;
    function ensureSpace(needed: number) {
      if (doc.y + needed > doc.page.height - doc.page.margins.bottom - FOOTER_RESERVE) {
        doc.addPage();
        doc.rect(0, 0, doc.page.width, 6).fill(BRAND);
        doc.fillColor(TEXT);
        doc.y = doc.page.margins.top;
      }
    }

    if (input.statusNote && !input.signature) {
      ensureSpace(30);
      doc.fontSize(9).font('Helvetica-Oblique').fillColor(TEXT_MUTED).text(input.statusNote, leftEdge, doc.y, { width: pageWidth });
      doc.fillColor(TEXT);
      doc.moveDown(1);
    }

    for (const wording of input.taxWording ?? []) {
      doc.font('Helvetica').fontSize(9.5);
      ensureSpace(16 + doc.heightOfString(wording, { width: pageWidth }));
      doc.fillColor(TEXT).text(wording, leftEdge, doc.y, { width: pageWidth });
      doc.moveDown(0.5);
    }

    if (input.notes) {
      const notesHeight = 16 + doc.heightOfString(input.notes, { width: pageWidth });
      ensureSpace(notesHeight);
      doc.font('Helvetica-Bold').fontSize(9).fillColor(TEXT_MUTED).text('NOTES', leftEdge, doc.y);
      doc.font('Helvetica').fontSize(9.5).fillColor(TEXT).text(input.notes, leftEdge, doc.y + 4, { width: pageWidth });
      doc.moveDown(1);
    }
    if (input.terms) {
      const termsHeight = 16 + doc.heightOfString(input.terms, { width: pageWidth });
      ensureSpace(termsHeight);
      doc.font('Helvetica-Bold').fontSize(9).fillColor(TEXT_MUTED).text('TERMS & CONDITIONS', leftEdge, doc.y);
      doc.font('Helvetica').fontSize(9.5).fillColor(TEXT).text(input.terms, leftEdge, doc.y + 4, { width: pageWidth });
    }

    if (input.signature) {
      const sigBlockHeight = 90;
      ensureSpace(sigBlockHeight);
      doc.y += 20;

      const sigWidth = 240;
      const sigX = rightEdge - sigWidth;

      if (hasSignatureFont) {
        doc.font('Signature').fontSize(30).fillColor(TEXT).text(input.signature.signerName, sigX, doc.y, { width: sigWidth, align: 'right' });
      } else {
        doc.font('Helvetica-Oblique').fontSize(16).fillColor(TEXT).text(input.signature.signerName, sigX, doc.y, { width: sigWidth, align: 'right' });
      }

      doc.moveTo(sigX, doc.y + 4).lineTo(rightEdge, doc.y + 4).strokeColor(BORDER).lineWidth(1).stroke();
      doc.y += 10;

      const sigMeta = input.signature.signerEmail
        ? `Signed by ${input.signature.signerEmail} on ${formatDate(input.signature.signedAt)}`
        : `Signed on ${formatDate(input.signature.signedAt)}`;
      doc.font('Helvetica').fontSize(8.5).fillColor(TEXT_MUTED).text(sigMeta, sigX, doc.y, { width: sigWidth, align: 'right' });
      doc.fillColor(TEXT);
    }

    const footerY = doc.page.height - doc.page.margins.bottom - 24;
    doc.moveTo(leftEdge, footerY).lineTo(rightEdge, footerY).strokeColor(BORDER).lineWidth(0.5).stroke();
    doc.font('Helvetica').fontSize(8).fillColor(TEXT_MUTED)
      .text(`${input.company.name} - ${input.docType} ${input.docNumber}`, leftEdge, footerY + 8, { width: pageWidth, align: 'center' });

    doc.end();
  });
}