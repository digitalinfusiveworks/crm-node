/**
 * GST tax invoices and credit notes for KeywordsFly's own SaaS billing.
 *
 * - Issued only after money is received, from the BillingPayment row.
 * - Numbers are gap-free per series per financial year (DocumentCounter).
 * - Seller and buyer details are snapshotted at issue time.
 * - If the seller profile is incomplete the invoice is NOT issued (a tax
 *   invoice with a blank GSTIN is worse than a late one); the payment is
 *   flagged and the SuperAdmin issues it later with
 *   POST /api/superadmin/billing/invoices/issue-pending.
 * - Billing v2 (BILLING_V2_PLAN.md §10): the invoice RECORD (number, amounts)
 *   is created inside the finalizePayment() transaction; the PDF is rendered
 *   ONCE afterwards by the outbox (storeInvoicePdf) and kept privately on S3.
 *   Downloads use a short-lived signed URL. A refund issues a credit note and
 *   a full refund marks the invoice `credited`.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Response } from 'express';
import PDFDocument from 'pdfkit';
import mongoose, { ClientSession } from 'mongoose';
import { invoiceBrand } from '../../config/payments';
import { buildObjectKey, putObject, getPresignedDownloadUrl, getObjectBytes, s3Configured } from '../s3Service';
import PlatformBillingProfile, { IPlatformBillingProfile } from '../../models/PlatformBillingProfile';
import BillingInvoice, { IBillingInvoice } from '../../models/BillingInvoice';
import BillingPayment, { IBillingPayment } from '../../models/BillingPayment';
import DocumentCounter from '../../models/DocumentCounter';
import { loadOwner, buyerDetails, money } from './billingSupport';
import { financialYear, shortFy, amountInWords, splitGross, splitPaid, hasGst, SupplyType } from './tax';

type Id = string | mongoose.Types.ObjectId;

export async function getSellerProfile(): Promise<IPlatformBillingProfile> {
  const found = await PlatformBillingProfile.findOne({ key: 'default' });
  if (found) return found;
  try {
    return await PlatformBillingProfile.create({ key: 'default' });
  } catch {
    return (await PlatformBillingProfile.findOne({ key: 'default' }))!;
  }
}

const REQUIRED_SELLER: Array<keyof IPlatformBillingProfile> = [
  'legalName', 'gstin', 'address', 'city', 'state', 'stateCode', 'postalCode', 'sacCode', 'signatoryName',
]; // PAN is optional: the GSTIN already carries it, and it is printed on the invoice only when it is filled in


/** Fields still empty. Pass 'export' to also require the LUT (needed for USD / foreign buyers). */
export function missingSellerFields(p: IPlatformBillingProfile | null, supplyType?: SupplyType): string[] {
  if (!p) return [...REQUIRED_SELLER, ...(supplyType === 'export' ? ['lutArn', 'lutFy'] : [])] as string[];
  const missing = REQUIRED_SELLER.filter((k) => !p[k]) as string[];
  if (supplyType === 'export') {
    if (!p.lutArn) missing.push('lutArn');
    if (!p.lutFy) missing.push('lutFy');
  }
  return missing;
}

export async function nextDocumentNumber(series: 'INV' | 'CN', prefix: string, date: Date, session?: ClientSession): Promise<{ number: string; fy: string }> {
  const fy = financialYear(date);
  // Inside the payment transaction, so an aborted payment never burns a number (GST needs gap-free series).
  const counter = await DocumentCounter.findOneAndUpdate(
    { series, fy },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, session }
  );
  const pad = series === 'INV' ? 6 : 4;
  return { number: `${prefix}/${shortFy(fy)}/${String(counter.seq).padStart(pad, '0')}`, fy };
}

function sellerSnapshot(p: IPlatformBillingProfile) {
  return {
    legalName: p.legalName!, tradeName: p.tradeName, gstin: p.gstin, pan: p.pan, cin: p.cin,
    address: p.address, city: p.city, state: p.state, stateCode: p.stateCode, postalCode: p.postalCode,
    country: p.country, email: p.supportEmail, phone: p.supportPhone,
    lutArn: p.lutArn, lutFy: p.lutFy, signatoryName: p.signatoryName, sacCode: p.sacCode,
  };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function lineDescription(pay: Pick<IBillingPayment, 'planCode' | 'purpose'>): string {
  const brand = invoiceBrand();
  const plan = pay.planCode ? cap(pay.planCode) : 'Subscription';
  switch (pay.purpose) {
    case 'plan_change':      return `${brand} CRM — plan change to ${plan} (prorated)`;
    case 'credit_topup':     return `${brand} CRM — credit top-up`;
    case 'extra_purchase':   return `${brand} CRM — additional seats and modules`;
    case 'renewal_bundle':   return `${brand} CRM ${plan} plan — renewal with additional seats and modules`;
    case 'renewal_paynow':   return `${brand} CRM ${plan} plan — renewal`;
    case 'prepaid_purchase': return `${brand} CRM ${plan} plan — prepaid`;
    case 'recurring_charge': return `${brand} CRM ${plan} plan — monthly`;
    default:                 return `${brand} CRM ${plan} plan subscription`;
  }
}

/**
 * The invoice line for a payment. With a coupon, the line keeps the TAXABLE value as
 * its amount (so lines still add up to taxableMinor) and also carries the list price
 * and the discount, which the PDF prints as price → "Less: coupon CODE" → taxable.
 */
export function invoiceLineFor(pay: Pick<IBillingPayment, 'taxableMinor' | 'discountMinor' | 'couponCode' | 'periodStart' | 'periodEnd'>, description: string, sacCode?: string) {
  const discount = Math.max(0, Math.round(pay.discountMinor || 0));
  return {
    description, sacCode, periodStart: pay.periodStart, periodEnd: pay.periodEnd,
    amountMinor: pay.taxableMinor,
    ...(discount > 0 ? {
      grossMinor: pay.taxableMinor + discount,
      discountMinor: discount,
      discountLabel: pay.couponCode ? `Less: coupon ${pay.couponCode}` : 'Less: discount',
    } : {}),
  };
}

/** Printed on a domestic invoice that carries no GST (an add-on the SuperAdmin sold without GST). */
export const GST_EXCLUDED_NOTE = 'GST excluded — no GST has been charged on this invoice.';
function GST_EXCLUDED_NOTE_IF(t: { supplyType?: SupplyType; cgstMinor?: number; sgstMinor?: number; igstMinor?: number }): string | undefined {
  return t.supplyType !== 'export' && !hasGst(t) ? GST_EXCLUDED_NOTE : undefined;
}

/**
 * Create the tax invoice record for a captured payment. Idempotent. Returns
 * null when the seller profile is incomplete. Pass the payment transaction's
 * session so the number and the record commit (or roll back) with the payment.
 */
export async function issueInvoiceRecord(pay: IBillingPayment, opts: { session?: ClientSession; description?: string; lines?: { description: string; amountMinor: number }[] } = {}): Promise<IBillingInvoice | null> {
  const session = opts.session;
  if (pay.billingInvoiceId) return BillingInvoice.findById(pay.billingInvoiceId).session(session || null);
  const existing = await BillingInvoice.findOne({ billingPaymentId: pay._id, kind: 'invoice' }).session(session || null);
  if (existing) {
    await BillingPayment.updateOne({ _id: pay._id }, { $set: { billingInvoiceId: existing._id } }, { session });
    return existing;
  }

  const seller = await getSellerProfile();
  const missing = missingSellerFields(seller, pay.supplyType);
  if (missing.length) {
    console.warn(`[billing] invoice for payment ${pay._id} not issued — seller profile missing: ${missing.join(', ')}`);
    return null;
  }

  const owner = await loadOwner(pay.workspaceId);
  const buyer = buyerDetails(owner);
  const issueDate = pay.paidAt || new Date();
  const { number, fy } = await nextDocumentNumber('INV', seller.invoicePrefix || 'KF', issueDate, session);

  const [invoice] = await BillingInvoice.create([{
    workspaceId: pay.workspaceId,
    kind: 'invoice',
    number, fy, issueDate,
    seller: sellerSnapshot(seller),
    buyer: {
      legalName: buyer.legalName, gstin: buyer.gstin, address: buyer.address, city: buyer.city, state: buyer.state,
      stateCode: buyer.stateCode || (buyer.gstin ? buyer.gstin.slice(0, 2) : undefined), postalCode: buyer.postalCode,
      country: buyer.country, email: buyer.email, phone: buyer.phone,
    },
    placeOfSupply: { state: buyer.state, stateCode: buyer.stateCode || (buyer.gstin ? buyer.gstin.slice(0, 2) : undefined), country: buyer.country },
    supplyType: pay.supplyType,
    reverseCharge: false,
    status: 'issued',
    // Itemised (seats / modules / tier / less coupon) when the lines add up to exactly the taxable value; else one line.
    lines: opts.lines?.length && opts.lines.reduce((s, l) => s + l.amountMinor, 0) === pay.taxableMinor
      ? opts.lines.map((l) => ({ description: l.description, sacCode: seller.sacCode, periodStart: pay.periodStart, periodEnd: pay.periodEnd, amountMinor: l.amountMinor }))
      : [invoiceLineFor(pay, opts.description || lineDescription(pay), seller.sacCode)],
    currency: pay.currency,
    discountMinor: pay.discountMinor || 0,
    couponCode: pay.discountMinor ? pay.couponCode : undefined,
    taxableMinor: pay.taxableMinor,
    cgstRate: pay.cgstMinor ? 9 : 0, cgstMinor: pay.cgstMinor,
    sgstRate: pay.sgstMinor ? 9 : 0, sgstMinor: pay.sgstMinor,
    igstRate: pay.igstMinor ? 18 : 0, igstMinor: pay.igstMinor,
    totalMinor: pay.amountMinor,
    inrEquivalentMinor: pay.inrEquivalentMinor,
    fxRate: pay.fxRate,
    notes: pay.supplyType === 'export'
      ? `Supply meant for export under LUT without payment of IGST. LUT ARN ${seller.lutArn} (FY ${seller.lutFy}).`
      : GST_EXCLUDED_NOTE_IF(pay),
    billingPaymentId: pay._id,
  }], { session });
  await BillingPayment.updateOne({ _id: pay._id }, { $set: { billingInvoiceId: invoice._id } }, { session });
  return invoice;
}

/** Issue the invoice for a payment outside the payment transaction (catch-up), and queue its PDF. */
export async function issueInvoiceForPayment(paymentId: Id): Promise<IBillingInvoice | null> {
  const pay = await BillingPayment.findById(paymentId);
  if (!pay || pay.status === 'failed' || pay.status === 'pending' || pay.needsReview) return null;
  const inv = await issueInvoiceRecord(pay);
  if (inv && !inv.pdf) {
    const { enqueueOutbox } = await import('./outbox');
    await enqueueOutbox({ type: 'invoice_pdf', dedupeKey: `invoice_pdf:${inv._id}`, workspaceId: inv.workspaceId, payload: { invoiceId: String(inv._id) } });
  }
  return inv;
}

/** Credit note for (part of) a refunded payment. Idempotent per refund id. */
export async function issueCreditNote(paymentId: Id, refund: { refundId: string; amountMinor: number; reason?: string }): Promise<IBillingInvoice | null> {
  const pay = await BillingPayment.findById(paymentId);
  if (!pay) return null;
  const dupe = await BillingInvoice.findOne({ kind: 'credit_note', refundId: refund.refundId });
  if (dupe) return dupe;
  const original = pay.billingInvoiceId ? await BillingInvoice.findById(pay.billingInvoiceId) : null;
  if (!original) {
    console.warn(`[billing] refund ${refund.refundId} on payment ${pay._id} has no invoice — credit note skipped`);
    return null;
  }
  const seller = await getSellerProfile();
  const split = splitPaid(refund.amountMinor, original.supplyType, hasGst(original));
  const { number, fy } = await nextDocumentNumber('CN', seller.creditNotePrefix || 'KFCN', new Date());
  const note = await BillingInvoice.create({
    status: 'issued',
    workspaceId: pay.workspaceId,
    kind: 'credit_note',
    number, fy, issueDate: new Date(),
    seller: original.seller,
    buyer: original.buyer,
    placeOfSupply: original.placeOfSupply,
    supplyType: original.supplyType,
    reverseCharge: false,
    lines: [{ description: `Credit against invoice ${original.number}${refund.reason ? ` — ${refund.reason}` : ''}`, sacCode: original.seller.sacCode, amountMinor: split.taxableMinor }],
    currency: original.currency,
    taxableMinor: split.taxableMinor,
    cgstRate: split.cgstRate, cgstMinor: split.cgstMinor,
    sgstRate: split.sgstRate, sgstMinor: split.sgstMinor,
    igstRate: split.igstRate, igstMinor: split.igstMinor,
    totalMinor: split.totalMinor,
    billingPaymentId: pay._id,
    originalInvoiceId: original._id,
    refundId: refund.refundId,
    reason: refund.reason,
    notes: GST_EXCLUDED_NOTE_IF({ supplyType: original.supplyType, cgstMinor: split.cgstMinor, sgstMinor: split.sgstMinor, igstMinor: split.igstMinor }),
  });
  await BillingPayment.updateOne({ _id: pay._id, 'refunds.refundId': refund.refundId }, { $set: { 'refunds.$.creditNoteId': note._id } });
  // Fully refunded → the invoice is credited (a partial refund leaves it issued with linked credit notes).
  const refreshed = await BillingPayment.findById(pay._id).select('amountMinor refundedMinor').lean();
  if (refreshed && (refreshed.refundedMinor || 0) >= refreshed.amountMinor) {
    await BillingInvoice.updateOne({ _id: original._id, status: 'issued' }, { $set: { status: 'credited' } });
  }
  const { enqueueOutbox } = await import('./outbox');
  await enqueueOutbox({ type: 'invoice_pdf', dedupeKey: `invoice_pdf:${note._id}`, workspaceId: note.workspaceId, payload: { invoiceId: String(note._id) } });
  return note;
}

/** Payments that still have no invoice (seller profile was incomplete at the time). */
export async function issuePendingInvoices(limit = 200): Promise<{ issued: number; skipped: number }> {
  const pending = await BillingPayment.find({
    billingInvoiceId: { $exists: false }, legacy: { $ne: true }, needsReview: { $ne: true },
    status: { $in: ['captured', 'refunded', 'partially_refunded', 'disputed'] },
  }).sort({ paidAt: 1 }).limit(limit).select('_id');
  let issued = 0, skipped = 0;
  for (const p of pending) {
    const inv = await issueInvoiceForPayment(p._id);
    if (inv) issued++; else skipped++;
  }
  return { issued, skipped };
}

// ─── PDF ───────────────────────────────────────────────────────────────────

function fmtDate(d?: Date): string {
  return d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '';
}

export function invoiceFileName(inv: Pick<IBillingInvoice, 'number'>): string {
  return `${inv.number.replace(/\//g, '-')}.pdf`;
}

/** Live render straight to the response — only a fallback while the stored PDF isn't there yet. */
export function streamBillingInvoicePdf(res: Response, inv: IBillingInvoice): void {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${invoiceFileName(inv)}"`);
  const doc = new PDFDocument({ size: 'A4', margin: 48 });
  doc.pipe(res);
  drawInvoice(doc, inv);
}

export function renderInvoicePdf(inv: IBillingInvoice): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: invoiceFileName(inv), CreationDate: inv.issueDate } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    drawInvoice(doc, inv);
  });
}

/** Outbox handler: render the PDF ONCE and keep it on S3. Never regenerates an existing file. */
export async function storeInvoicePdf(invoiceId: Id): Promise<'stored' | 'exists' | 'missing' | 'no_s3'> {
  const inv = await BillingInvoice.findById(invoiceId);
  if (!inv) return 'missing';
  if (inv.pdf?.s3Key) return 'exists';
  if (!s3Configured()) throw new Error('S3 is not configured (AWS_REGION / AWS_S3_BUCKET) — invoice PDF will be retried');
  const body = await renderInvoicePdf(inv);
  const key = buildObjectKey({ workspaceId: String(inv.workspaceId), module: 'billingInvoice', entityId: String(inv._id), fileName: invoiceFileName(inv) });
  await putObject({ key, body, contentType: 'application/pdf' });
  await BillingInvoice.updateOne(
    { _id: inv._id, $or: [{ pdf: null }, { pdf: { $exists: false } }] },
    { $set: { pdf: { s3Key: key, sha256: crypto.createHash('sha256').update(body).digest('hex'), sizeBytes: body.length, generatedAt: new Date() } } }
  );
  return 'stored';
}

/** Short-lived signed download URL for a stored invoice PDF, or null if it isn't stored yet. */
export async function invoiceDownloadUrl(inv: IBillingInvoice): Promise<string | null> {
  if (!inv.pdf?.s3Key || !s3Configured()) return null;
  return getPresignedDownloadUrl({ key: inv.pdf.s3Key, downloadFileName: invoiceFileName(inv), expiresInSeconds: 5 * 60 });
}

/**
 * The invoice PDF as bytes, for the in-app preview and download. The stored copy (S3) is the one that
 * was issued, so it is served when it exists; otherwise (S3 off in dev, or the PDF not rendered yet)
 * it is drawn from the invoice snapshot, which holds every amount and party printed on it.
 */
export async function invoiceFileBytes(inv: IBillingInvoice): Promise<Buffer> {
  if (inv.pdf?.s3Key && s3Configured()) {
    try { return await getObjectBytes(inv.pdf.s3Key); }
    catch (err) { console.warn(`[billing] stored PDF for ${inv.number} unreadable, drawing it live:`, (err as Error)?.message); }
  }
  return renderInvoicePdf(inv);
}

/**
 * The built-in PDF fonts have no rupee sign (₹ prints as "¹"), so invoices use the DejaVu fonts the repo already
 * ships. Looked up beside the compiled code and in the source tree (tsc doesn't copy assets); if neither is
 * there the invoice still renders, in Helvetica, rather than failing.
 */
function invoiceFontPath(name: string): string | undefined {
  return [
    path.resolve(__dirname, '../../assets/fonts', name),
    path.resolve(__dirname, '../../../src/assets/fonts', name),
  ].find((p) => fs.existsSync(p));
}

function drawInvoice(doc: PDFKit.PDFDocument, inv: IBillingInvoice): void {
  const regular = invoiceFontPath('DejaVuSans.ttf'), bold = invoiceFontPath('DejaVuSans-Bold.ttf');
  if (regular) doc.registerFont('KFRegular', regular);
  if (bold) doc.registerFont('KFBold', bold);
  const fr = regular ? 'KFRegular' : 'Helvetica';
  const fb = bold ? 'KFBold' : 'Helvetica-Bold';
  // No GST charged on a domestic supply → plain "INVOICE" (a "TAX INVOICE" with no tax lines confuses people).
  const gstExcluded = inv.kind !== 'credit_note' && inv.supplyType !== 'export' && !hasGst(inv);
  const title = inv.kind === 'credit_note' ? 'CREDIT NOTE' : gstExcluded ? 'INVOICE' : 'TAX INVOICE';

  const s = inv.seller, b = inv.buyer;
  // Brand on the left, document title on the right, same baseline.
  const headY = doc.y;
  doc.fontSize(20).font(fb).fillColor('#4c3bcf').text(invoiceBrand(), 48, headY, { width: 250 });
  doc.fontSize(18).fillColor('#000').text(title, 300, headY, { width: 247, align: 'right' });
  doc.x = 48;
  doc.moveDown(0.3).fontSize(10).font(fr)
    .text(`${inv.kind === 'credit_note' ? 'Credit note' : 'Invoice'} no: ${inv.number}`, { align: 'right' })
    .text(`Date: ${fmtDate(inv.issueDate)}`, { align: 'right' });

  doc.moveDown(1).font(fb).fontSize(11).text(s.legalName);
  doc.font(fr).fontSize(9);
  if (s.tradeName) doc.text(`Trade name: ${s.tradeName}`);
  doc.text([s.address, s.city, s.state && `${s.state} (${s.stateCode})`, s.postalCode].filter(Boolean).join(', '));
  doc.text(`GSTIN: ${s.gstin || '-'}${s.pan ? `    PAN: ${s.pan}` : ''}${s.cin ? `    CIN: ${s.cin}` : ''}`);
  if (s.email || s.phone) doc.text([s.email, s.phone].filter(Boolean).join('  ·  '));

  doc.moveDown(1).font(fb).fontSize(10).text('Bill to');
  doc.font(fr).fontSize(9).text(b.legalName);
  doc.text([b.address, b.city, b.state, b.postalCode, b.country].filter(Boolean).join(', '));
  if (b.gstin) doc.text(`GSTIN: ${b.gstin}`);
  doc.text(`Place of supply: ${[inv.placeOfSupply.state, inv.placeOfSupply.stateCode && `(${inv.placeOfSupply.stateCode})`, inv.supplyType === 'export' ? inv.placeOfSupply.country : ''].filter(Boolean).join(' ')}`);
  doc.text('Reverse charge: No');

  doc.moveDown(1);
  const startY = doc.y;
  doc.font(fb).fontSize(9).text('Description', 48, startY).text('SAC', 340, startY).text(`Amount (${inv.currency})`, 420, startY, { width: 127, align: 'right' });
  doc.moveTo(48, doc.y + 4).lineTo(547, doc.y + 4).stroke();
  doc.moveDown(0.6).font(fr);
  inv.lines.forEach((l, i) => {
    const y = doc.y;
    // Itemised invoices: the period is printed once, under the first line.
    const period = i === 0 && l.periodStart && l.periodEnd ? `\nPeriod: ${fmtDate(l.periodStart)} – ${fmtDate(l.periodEnd)}` : '';
    doc.text(l.description + period, 48, y, { width: 280 });
    const after = doc.y;
    const discounted = !!(l.discountMinor && l.discountMinor > 0 && l.grossMinor);
    const shown = discounted ? l.grossMinor! : l.amountMinor;
    doc.text(l.sacCode || '', 340, y).text(shown < 0 ? `-${money(-shown, inv.currency)}` : money(shown, inv.currency), 420, y, { width: 127, align: 'right' });
    doc.y = Math.max(after, doc.y);
    if (discounted) {
      doc.moveDown(0.3);
      const dy = doc.y;
      doc.text(l.discountLabel || 'Less: discount', 48, dy, { width: 280 }).text(`-${money(l.discountMinor!, inv.currency)}`, 420, dy, { width: 127, align: 'right' });
    }
    doc.moveDown(0.4);
  });
  doc.moveTo(48, doc.y).lineTo(547, doc.y).stroke().moveDown(0.5);

  const row = (label: string, value: string, bold = false) => {
    const y = doc.y;
    doc.font(bold ? fb : fr).text(label, 300, y, { width: 120 }).text(value, 420, y, { width: 127, align: 'right' });
    doc.moveDown(0.3);
  };
  row('Taxable value', money(inv.taxableMinor, inv.currency));
  if (inv.cgstMinor) row(`CGST @ ${inv.cgstRate}%`, money(inv.cgstMinor, inv.currency));
  if (inv.sgstMinor) row(`SGST @ ${inv.sgstRate}%`, money(inv.sgstMinor, inv.currency));
  if (inv.igstMinor) row(`IGST @ ${inv.igstRate}%`, money(inv.igstMinor, inv.currency));
  if (inv.supplyType === 'export') row('IGST', '0.00 (LUT)');
  else if (gstExcluded) row('GST', 'Excluded');
  row('Total', money(inv.totalMinor, inv.currency), true);
  if (inv.inrEquivalentMinor) row(`INR equivalent @ ${inv.fxRate}`, money(inv.inrEquivalentMinor, 'INR'));

  doc.moveDown(0.8).font(fr).fontSize(9).text(`Amount in words: ${amountInWords(inv.totalMinor, inv.currency)}`, 48);
  if (inv.kind === 'credit_note' && inv.reason) doc.text(`Reason: ${inv.reason}`);
  if (inv.notes) doc.moveDown(0.5).text(inv.notes);

  doc.moveDown(2).font(fb).text(`For ${s.legalName}`, { align: 'right' });
  doc.moveDown(1.5).font(fr).text(s.signatoryName ? `${s.signatoryName}, Authorised Signatory` : 'Authorised Signatory', { align: 'right' });
  doc.moveDown(2).fontSize(8).fillColor('#666').text('This is a computer-generated document.', { align: 'center' });
  doc.end();
}

export { splitGross };
