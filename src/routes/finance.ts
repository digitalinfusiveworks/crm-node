import { isDeepStrictEqual } from 'node:util';
import { withTaxWriteLock } from '../services/finance/taxWriteLock';
import { FinanceConfiguration, financeSettingsFields, getFinanceSettings, validateFinanceConfiguration, validateExtendedFinanceSettings } from '../services/finance/configuration';
import { Request, Response, Router } from 'express';
import PDFDocument from 'pdfkit';
import bankingRoutes from './banking';
import taxRoutes from './financeTax';
import { requireAuth, requireAnyPermission, requirePermission } from '../middleware/auth';
import { financeResponseError } from '../controllers/invoices';
import Client from '../models/Client';
import FinanceReminder from '../models/FinanceReminder';
import EmailOutbox from '../models/EmailOutbox';
import Invoice from '../models/Invoice';
import User from '../models/User';
import { collectionSummary, collectionsReport, outstandingInvoices, pageOptions, refundRequests, transactionCsv, transactions, withholdingActivity } from '../services/finance/reports';
import {
  FinanceError, currencyFactor, financeActor, financeId, listInvoicePayments, requestRefund, settleRefund,
} from '../services/finance/ledger';
import { queueFinanceReminder } from '../services/finance/reminders';
import { renderFinancialReportPdf } from '../services/finance/financialReportPdf';
import { financialReport, financialReportCsv, financialReportExport } from '../services/finance/financialReports';

const router = Router();
// Every Finance area has its own permission (see config/financeModules.ts). Each sub-router and route below
// declares the module + action it needs; the owner and Admin-access roles always pass.
router.use('/banking', bankingRoutes);   // 'banking'
router.use('/tax', taxRoutes);           // 'financeTax'
router.use(requireAuth);

function financeRoute(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try { await fn(req, res); }
    catch (error) { if (!res.headersSent) financeResponseError(res, error); }
  };
}

function requireId(value: unknown, name: string) {
  const id = financeId(value);
  if (!id) throw new FinanceError(404, 'RECORD_NOT_FOUND', `${name} not found.`);
  return id;
}

router.get('/configuration', requireAnyPermission(['financeSettings', 'read'], ['invoices', 'read'], ['quotations', 'read'], ['financeTax', 'read'], ['financePayments', 'read'], ['financeReports', 'read']), financeRoute(async (req, res) => {
  res.json({ ...await getFinanceSettings(financeActor(req).workspaceId),
    canPublish: (req as Request & { accountType?: string }).accountType === 'owner' });
}));

router.get('/tax/issued-invoices', requirePermission('financeTax', 'read'), financeRoute(async (req, res) => {
  const { workspaceId } = financeActor(req);
  const { page, limit } = pageOptions(req.query);
  const result = await Invoice.aggregate([
    { $match: { workspaceId, taxSnapshot: { $exists: true }, sentAt: { $type: 'date' },
      ...(req.query.reverseCharge === 'true' ? { 'taxSnapshot.evaluation.lines.treatment': 'reverse_charge' } : {}), } },
    { $project: { invoiceNumber: 1, currency: 1, taxableAmount: 1, totalTax: 1, grandTotal: 1,
      recipientTaxMinor: { $ifNull: ['$taxSnapshot.evaluation.totals.recipientTaxMinor', 0] },
      events: [
        { kind: 'Issued', date: '$sentAt', sign: 1 },
        { kind: 'Reversal', date: { $ifNull: ['$voidedAt', '$cancelledAt'] }, sign: -1 },
      ],
    } },
    { $unwind: '$events' },
    { $match: { 'events.date': { $type: 'date' } } },
    { $set: {
      date: '$events.date', kind: '$events.kind',
      recipientTaxMinor: { $multiply: ['$recipientTaxMinor', '$events.sign'] },
      taxableAmount: { $multiply: [{ $toDecimal: '$taxableAmount' }, '$events.sign'] },
      totalTax: { $multiply: [{ $toDecimal: '$totalTax' }, '$events.sign'] },
      grandTotal: { $multiply: [{ $toDecimal: '$grandTotal' }, '$events.sign'] },
    } },
    { $facet: {
      items: [
        { $sort: { date: -1, _id: -1, kind: 1 } }, { $skip: (page - 1) * limit }, { $limit: limit },
        { $project: { invoiceNumber: 1, currency: 1, date: 1, kind: 1, recipientTaxMinor: 1,
          taxableAmount: { $toDouble: '$taxableAmount' }, totalTax: { $toDouble: '$totalTax' },
          grandTotal: { $toDouble: '$grandTotal' },
        } },
      ],
      totals: [
        { $group: { _id: '$currency', tax: { $sum: '$totalTax' }, recipientTaxMinor: { $sum: '$recipientTaxMinor' } } },
        { $project: { tax: { $toDouble: '$tax' }, recipientTaxMinor: 1 } }, { $sort: { _id: 1 } },
      ],
      count: [{ $count: 'total' }],
    } },
  ]);
  res.json({ items: result[0]?.items ?? [], totals: result[0]?.totals ?? [], total: result[0]?.count[0]?.total ?? 0, page, limit });
}));

router.put('/configuration', requirePermission('financeSettings', 'update'), financeRoute(async (req, res) => {
  const { workspaceId, actorId } = financeActor(req);
  if ((req as Request & { accountType?: string }).accountType !== 'owner') {
    throw new FinanceError(403, 'FINANCE_CONFIG_FORBIDDEN', 'Only the workspace owner can publish finance settings.');
  }
  await withTaxWriteLock(workspaceId, async checkLease => {
    const basics = validateFinanceConfiguration(req.body);
    const current = await getFinanceSettings(workspaceId);
    const values = { ...basics, ...validateExtendedFinanceSettings(req.body, current) };
    if (current.revision !== req.body.revision) {
      throw new FinanceError(409, 'FINANCE_CONFIG_STALE', 'Settings changed. Reload and review the latest version.');
    }
    const { revision: currentRevision, ...currentValues } = current;
    if (isDeepStrictEqual(currentValues, values)) {
      res.json({ ...currentValues, revision: currentRevision, canPublish: true });
      return;
    }
    const revision = req.body.revision + 1;
    const version = { ...values, revision, actor: actorId, at: new Date() };
    await checkLease();
    const saved = await FinanceConfiguration.findOneAndUpdate(
      { _id: workspaceId, workspaceId, revision: req.body.revision },
      { $set: { ...values, revision }, $push: { versions: version } },
      { returnDocument: 'after' },
    ).select(financeSettingsFields).lean();
    if (!saved) throw new FinanceError(409, 'FINANCE_CONFIG_STALE', 'Settings changed. Reload and review the latest version.');
    res.json({ ...saved, canPublish: true });
  });
}));

router.get('/withholding', requirePermission('financeTax', 'read'), financeRoute(async (req, res) => {
  res.json(await withholdingActivity(financeActor(req).workspaceId, req.query));
}));

router.get('/reports/:report/export', requirePermission('financeReports', 'read'), financeRoute(async (req, res) => {
  const name = String(req.params.report);
  const { workspaceId } = financeActor(req);
  const { format } = req.query;
  if (format === undefined || format === 'csv') {
    const csv = await financialReportCsv(workspaceId, name, req.query);
    res.type('text/csv; charset=utf-8').attachment(`finance-${name}.csv`).send(csv);
    return;
  }
  if (format !== 'xlsx' && format !== 'pdf') {
    throw new FinanceError(422, 'INVALID_REPORT_FORMAT', 'Choose Excel, PDF or CSV.');
  }
  const report = await financialReportExport(workspaceId, name, req.query);
  if (format === 'xlsx') {
    res.json(report);
    return;
  }
  const pdf = await renderFinancialReportPdf(report);
  res.attachment(`finance-${name}.pdf`).type('application/pdf').send(pdf);
}));
router.get('/reports/:report', requirePermission('financeReports', 'read'), financeRoute(async (req, res) => {
  const name = String(req.params.report);
  res.json(await financialReport(financeActor(req).workspaceId, name, req.query));
}));

router.get('/transactions', requirePermission('financePayments', 'read'), financeRoute(async (req, res) => {
  res.json(await transactions(financeActor(req).workspaceId, req.query));
}));
router.get('/transactions/export', requirePermission('financePayments', 'read'), financeRoute(async (req, res) => {
  const csv = await transactionCsv(financeActor(req).workspaceId, req.query);
  res.type('text/csv; charset=utf-8').attachment('customer-transactions.csv').send(csv);
}));
router.get('/collections', requirePermission('financePayments', 'read'), financeRoute(async (req, res) => {
  res.json(await collectionsReport(financeActor(req).workspaceId, req.query));
}));
router.get('/collections/summary', requirePermission('financePayments', 'read'), financeRoute(async (req, res) => {
  res.json(await collectionSummary(financeActor(req).workspaceId));
}));
router.get('/outstanding', requirePermission('financePayments', 'read'), financeRoute(async (req, res) => {
  res.json(await outstandingInvoices(financeActor(req).workspaceId, req.query));
}));
router.get('/refunds', requirePermission('financeRefunds', 'read'), financeRoute(async (req, res) => {
  res.json(await refundRequests(financeActor(req).workspaceId, req.query));
}));
router.post('/invoices/:invoiceId/payments/:paymentId/refunds', requirePermission('financeRefunds', 'write'), financeRoute(async (req, res) => {
  const result = await requestRefund(req, requireId(req.params.invoiceId, 'Invoice'), requireId(req.params.paymentId, 'Payment'));
  res.status(result.replayed ? 200 : 201).json(result);
}));
router.post('/invoices/:invoiceId/refunds/:refundId/:decision', requirePermission('financeRefunds', 'update'), financeRoute(async (req, res) => {
  const rejected = req.params.decision === 'reject';
  if (!rejected && req.params.decision !== 'confirm') {
    throw new FinanceError(404, 'RECORD_NOT_FOUND', 'Refund action not found.');
  }
  const result = await settleRefund(req, requireId(req.params.invoiceId, 'Invoice'), requireId(req.params.refundId, 'Refund'), rejected);
  res.json(result);
}));
router.post('/invoices/:invoiceId/reminders', requirePermission('financePayments', 'write'), financeRoute(async (req, res) => {
  const result = await queueFinanceReminder(req, requireId(req.params.invoiceId, 'Invoice'));
  res.status(202).json(result);
}));
router.get('/reminders', requirePermission('financePayments', 'read'), financeRoute(async (req, res) => {
  const { workspaceId } = financeActor(req);
  const { page, limit } = pageOptions(req.query);
  const filter = { workspaceId, ...(req.query.invoiceId ? { invoiceId: requireId(req.query.invoiceId, 'Invoice') } : {}) };
  const [rows, total] = await Promise.all([
    FinanceReminder.find(filter).select('-requestHash').sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    FinanceReminder.countDocuments(filter),
  ]);
  const statuses = await EmailOutbox.find({ workspaceId, _id: { $in: rows.map(row => row._id) } })
    .select('status lastError cancelReason sentAt provider').lean();
  const byId = new Map(statuses.map(row => [String(row._id), row]));
  res.json({ items: rows.map(row => {
    const state = byId.get(String(row._id));
    const deliveryProvider = state?.provider || row.deliveryProvider;
    const status = state?.status || row.status;
    return { ...row, status: status === 'sent' && deliveryProvider === 'log' ? 'logged' : status, sentAt: state?.sentAt || row.sentAt,
      lastError: state?.cancelReason || state?.lastError || row.lastError };
  }), total, page, limit });
}));
router.get('/invoices/:invoiceId/payments/:paymentId/receipt', requireAnyPermission(['financePayments', 'read'], ['invoices', 'read']), financeRoute(async (req, res) => {
  const { workspaceId } = financeActor(req);
  const invoiceId = requireId(req.params.invoiceId, 'Invoice');
  const paymentId = requireId(req.params.paymentId, 'Payment');
  const invoice = await Invoice.findOne({ _id: invoiceId, workspaceId }).select('+financeEntries').lean();
  if (!invoice) throw new FinanceError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
  const payment = (await listInvoicePayments(invoice)).find(row => row._id.equals(paymentId));
  if (!payment) throw new FinanceError(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
  const [owner, client] = await Promise.all([
    User.findById(workspaceId).select('company name').lean(),
    Client.findOne({ _id: invoice.clientId, workspaceId }).select('companyName contactName').lean(),
  ]);
  const pdf = new PDFDocument({ margin: 54, size: 'A4' });
  res.type('application/pdf').attachment(`receipt-${paymentId}.pdf`);
  pdf.pipe(res);
  pdf.fontSize(12).text(owner?.company?.name || owner?.name || 'Customer Finance');
  pdf.moveDown().fontSize(24).text(payment.status === 'Voided' ? 'Voided payment receipt' : 'Payment receipt');
  pdf.moveDown().fontSize(12).text(`Receipt ${paymentId}`);
  pdf.text(`Invoice ${invoice.invoiceNumber}`);
  if (client) pdf.text(`Received from ${client.companyName || client.contactName}`);
  pdf.text(`Date ${payment.paymentDate.toISOString().slice(0, 10)}`);
  pdf.text(`Amount received ${payment.currency} ${payment.amount}`);
  if (payment.withholdingMinor) {
    const factor = currencyFactor(payment.currency);
    pdf.text(`Tax withheld ${payment.currency} ${payment.withholdingMinor / factor}`);
    pdf.text(`Invoice settlement ${payment.currency} ${(Math.round(payment.amount * factor) + payment.withholdingMinor) / factor}`);
    if (payment.withholdingReference) pdf.text(`Withholding reference ${payment.withholdingReference}`);
  }
  if (payment.amount > 0) pdf.text(`Payment method ${payment.paymentMethod}`);
  if (payment.referenceNumber) pdf.text(`Reference ${payment.referenceNumber}`);
  pdf.end();
}));

export default router;
