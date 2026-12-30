import { Request } from 'express';
import { PipelineStage, Types } from 'mongoose';
import Client from '../../models/Client';
import Invoice from '../../models/Invoice';
import Payment, { PAYMENT_METHODS } from '../../models/Payment';
import { collectibleStatuses, currencyUnitExpression, FinanceError, financeDate, financeId, financeText, paymentHistory } from './ledger';
import { financeToday } from './dates';

type Query = Request['query'];
type Fields = Record<string, unknown>;
const invalidFilter = (message: string) => new FinanceError(422, 'INVALID_FINANCE_FILTER', message);
export const pageOptions = (q: Query) => ({
  page: Math.min(10000, Math.max(1, Number.parseInt(String(q.page || '1'), 10) || 1)),
  limit: Math.min(100, Math.max(1, Number.parseInt(String(q.limit || '25'), 10) || 25)),
});

function scope(q: Query, workspaceId: Types.ObjectId): Fields {
  const result: Fields = { workspaceId };
  if (q.clientId) {
    const clientId = financeId(q.clientId);
    if (!clientId) throw invalidFilter('Choose a valid client.');
    result.clientId = clientId;
  }
  if (q.currency) {
    if (typeof q.currency !== 'string' || !/^[A-Z]{3}$/.test(q.currency)) throw invalidFilter('Choose a valid currency code.');
    result.currency = q.currency;
  }
  return result;
}

function clientLookup(): PipelineStage.FacetPipelineStage[] {
  return [
    { $lookup: {
      from: Client.collection.name, let: { clientId: '$clientId', workspace: '$workspaceId' },
      pipeline: [
        { $match: { $expr: { $and: [{ $eq: ['$_id', '$$clientId'] }, { $eq: ['$workspaceId', '$$workspace'] }] } } },
        { $project: { _id: 1, companyName: 1, contactName: 1 } },
      ], as: 'client',
    } },
    { $set: { client: { $first: '$client' } } },
  ];
}

function search(q: Query, fields: string[]): PipelineStage[] {
  const query = financeText(q.search, 'Search', 120);
  if (!query) return [];
  const pattern = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [{ $match: { $or: fields.map(field => ({ [field]: { $regex: pattern, $options: 'i' } })) } }];
}

function paging(q: Query): PipelineStage.FacetPipelineStage[] {
  const { page, limit } = pageOptions(q);
  return [{ $skip: (page - 1) * limit }, { $limit: limit }];
}

export function transactionStages(workspaceId: Types.ObjectId, q: Query, banking?: { invoiceId?: Types.ObjectId }): PipelineStage[] {
  const where = scope(q, workspaceId);
  const invoiceWhere = banking?.invoiceId ? { ...where, _id: banking.invoiceId } : where;
  const paymentWhere = banking?.invoiceId ? { ...where, invoiceId: banking.invoiceId } : where;
  const filter: Fields = {};
  if (q.type) {
    if (!['receipt', 'void', 'refund'].includes(String(q.type))) throw invalidFilter('Choose a valid transaction type.');
    filter.kind = q.type;
  }
  if (q.method) {
    if (!(PAYMENT_METHODS as readonly string[]).includes(String(q.method))) throw invalidFilter('Choose a valid payment method.');
    filter.paymentMethod = q.method;
  }
  const from = q.from ? financeDate(q.from, 'Start date') : undefined;
  const to = q.to ? financeDate(q.to, 'End date') : undefined;
  const upper = to && (String(q.to).length === 10 ? new Date(+to + 86400000 - 1) : to);
  if (from && upper && from > upper) throw invalidFilter('The start date must be on or before the end date.');
  if (from || upper) filter.effectiveAt = { ...(from ? { $gte: from } : {}), ...(upper ? { $lte: upper } : {}) };
  return [
    { $match: invoiceWhere },
    ...(banking ? [{ $set: {
      voidedBankReceipts: { $map: { input: { $filter: {
        input: { $ifNull: ['$financeEntries', []] }, as: 'entry', cond: { $eq: ['$$entry.kind', 'void'] },
      } }, as: 'entry', in: '$$entry.paymentId' } },
    } }] : []),
    { $unwind: '$financeEntries' },
    ...(banking ? [{ $match: { $expr: { $or: [
      { $ne: ['$financeEntries.kind', 'receipt'] },
      { $not: [{ $in: ['$financeEntries._id', '$voidedBankReceipts'] }] },
    ] } } }] : []),
    { $match: { 'financeEntries.kind': { $in: ['receipt', 'void', 'refund'] } } },
    { $project: {
      _id: '$financeEntries._id', workspaceId: 1, clientId: 1, invoiceId: '$_id', invoiceNumber: 1, currency: 1,
      kind: '$financeEntries.kind', amountMinor: '$financeEntries.amountMinor',
      effectiveAt: '$financeEntries.effectiveAt', recordedAt: '$financeEntries.recordedAt',
      referenceNumber: '$financeEntries.referenceNumber', paymentMethod: '$financeEntries.paymentMethod',
      paymentId: { $ifNull: ['$financeEntries.paymentId', '$financeEntries._id'] }, createdBy: '$financeEntries.createdBy',
      createdByModel: '$financeEntries.createdByModel', reason: '$financeEntries.reason',
    } },
    { $unionWith: { coll: Payment.collection.name, pipeline: [
      { $match: paymentWhere },
      { $lookup: {
        from: Invoice.collection.name, let: { invoiceId: '$invoiceId', workspace: '$workspaceId' },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$_id', '$$invoiceId'] }, { $eq: ['$workspaceId', '$$workspace'] }] } } },
          { $project: { invoiceNumber: 1, ...(banking ? { financeEntries: 1 } : {}) } },
        ], as: 'invoice',
      } },
      { $unwind: '$invoice' },
      ...(banking ? [{ $match: { status: { $ne: 'Voided' }, $expr: { $not: [{ $in: [
        '$_id', { $map: { input: { $filter: {
          input: { $ifNull: ['$invoice.financeEntries', []] }, as: 'entry', cond: { $eq: ['$$entry.kind', 'void'] },
        } }, as: 'entry', in: '$$entry.paymentId' } },
      ] }] } } }] : []),
      { $set: {
        rows: { $cond: [{ $eq: ['$status', 'Voided'] }, ['receipt', 'void'], ['receipt']] },
        storedId: '$_id',
      } },
      { $unwind: '$rows' },
      { $project: {
        _id: { $concat: [{ $toString: '$storedId' }, ':', '$rows'] },
        workspaceId: 1, clientId: 1, invoiceId: 1, invoiceNumber: '$invoice.invoiceNumber', currency: 1,
        kind: '$rows', amountMinor: { $round: [{ $multiply: ['$amount', currencyUnitExpression('$currency')] }, 0] },
        effectiveAt: { $cond: [{ $eq: ['$rows', 'void'] }, { $ifNull: ['$voidedAt', '$updatedAt'] }, '$paymentDate'] },
        recordedAt: { $cond: [{ $eq: ['$rows', 'void'] }, { $ifNull: ['$voidedAt', '$updatedAt'] }, '$createdAt'] },
        paymentMethod: 1, referenceNumber: 1, paymentId: '$storedId',
        createdBy: { $cond: [{ $eq: ['$rows', 'void'] }, '$$REMOVE', '$createdBy'] },
        createdByModel: { $cond: [{ $eq: ['$rows', 'void'] }, '$$REMOVE', '$createdByModel'] },
        reason: { $cond: [{ $eq: ['$rows', 'void'] }, '$voidedReason', '$$REMOVE'] },
      } },
    ] } },
    { $match: { amountMinor: { $gt: 0 }, ...filter } },
    { $set: {
      _id: { $toString: '$_id' },
      signedMinor: { $cond: [{ $eq: ['$kind', 'receipt'] }, '$amountMinor', { $multiply: [-1, '$amountMinor'] }] },
    } },
    ...clientLookup(),
    ...search(q, ['invoiceNumber', 'client.companyName', 'client.contactName', 'referenceNumber']),
  ];
}

export async function withholdingActivity(workspaceId: Types.ObjectId, q: Query) {
  const { page, limit } = pageOptions(q);
  const [result] = await Invoice.aggregate([
    { $match: { workspaceId, 'financeEntries.withholdingMinor': { $gt: 0 } } },
    { $unwind: '$financeEntries' },
    { $match: { 'financeEntries.withholdingMinor': { $gt: 0 }, 'financeEntries.kind': { $in: ['receipt', 'void'] } } },
    { $project: {
      _id: '$financeEntries._id', workspaceId: 1, clientId: 1, invoiceId: '$_id', invoiceNumber: 1, currency: 1,
      kind: '$financeEntries.kind', date: '$financeEntries.effectiveAt',
      cashMinor: '$financeEntries.amountMinor', withholdingMinor: '$financeEntries.withholdingMinor',
      withholdingReference: '$financeEntries.withholdingReference',
    } },
    { $facet: {
      items: [{ $sort: { date: -1, _id: -1 } }, ...paging(q), ...clientLookup(),
        { $project: { workspaceId: 0, clientId: 0, 'client._id': 0 } }],
      totals: [{ $group: {
        _id: '$currency',
        netMinor: { $sum: { $cond: [
          { $eq: ['$kind', 'void'] }, { $multiply: ['$withholdingMinor', -1] }, '$withholdingMinor',
        ] } },
      } }, { $sort: { _id: 1 } }],
      count: [{ $count: 'total' }],
    } },
  ]).allowDiskUse(true);
  return { items: result.items, totals: result.totals, total: result.count[0]?.total ?? 0, page, limit };
}

const transactionOrder: PipelineStage.Sort = { $sort: { effectiveAt: -1, _id: -1 } };
const transactionTotals: PipelineStage.FacetPipelineStage[] = [
  { $group: { _id: '$currency',
    receipt: { $sum: { $cond: [{ $eq: ['$kind', 'receipt'] }, '$amountMinor', 0] } },
    void: { $sum: { $cond: [{ $eq: ['$kind', 'void'] }, '$amountMinor', 0] } },
    refund: { $sum: { $cond: [{ $eq: ['$kind', 'refund'] }, '$amountMinor', 0] } },
    net: { $sum: '$signedMinor' },
  } },
  { $sort: { _id: 1 } },
];

export async function transactions(workspaceId: Types.ObjectId, q: Query) {
  const [result = { items: [], count: [], totals: [] }] = await Invoice.aggregate([
    ...transactionStages(workspaceId, q),
    { $facet: {
      items: [transactionOrder, ...paging(q)],
      count: [{ $count: 'total' }],
      totals: transactionTotals,
    } },
  ]).allowDiskUse(true);
  const receiptInvoices = new Map<string, Types.ObjectId>();
  for (const row of result.items) {
    if (row.kind === 'receipt') receiptInvoices.set(String(row.invoiceId), row.invoiceId);
  }
  const refundable = new Map<string, number>();
  if (receiptInvoices.size) {
    const ids = [...receiptInvoices.values()];
    const [invoices, legacy] = await Promise.all([
      Invoice.find({ workspaceId, _id: { $in: ids } }).select('+financeEntries').lean(),
      Payment.find({ workspaceId, invoiceId: { $in: ids } }).lean(),
    ]);
    const legacyByInvoice = new Map<string, typeof legacy>();
    for (const payment of legacy) {
      const key = String(payment.invoiceId);
      const group = legacyByInvoice.get(key) || [];
      group.push(payment);
      legacyByInvoice.set(key, group);
    }
    for (const invoice of invoices) {
      for (const payment of paymentHistory(invoice, legacyByInvoice.get(String(invoice._id)) || [])) {
        refundable.set(String(payment._id), payment.refundableMinor);
      }
    }
  }
  const items = result.items.map((row: { kind: string; paymentId: Types.ObjectId }) =>
    row.kind === 'receipt' ? { ...row, refundableMinor: refundable.get(String(row.paymentId)) ?? 0 } : row);
  return { items, totals: result.totals, total: result.count[0]?.total || 0, ...pageOptions(q) };
}

export const csvCell = (value: unknown) => {
  if (typeof value === 'number') return String(value);
  const text = String(value ?? '');
  const safe = /^[\s\uFEFF]*[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
};

export async function transactionCsv(workspaceId: Types.ObjectId, q: Query) {
  const rows = await Invoice.aggregate([
    ...transactionStages(workspaceId, q), transactionOrder, { $limit: 10001 },
  ]).allowDiskUse(true);
  if (rows.length > 10000) throw invalidFilter('Narrow the export to 10,000 transactions or fewer.');
  const lines = [['Date (UTC)', 'Invoice', 'Customer', 'Type', 'Method', 'Currency', 'Amount (minor units)', 'Reference', 'Payment ID']];
  for (const row of rows) lines.push([
    row.effectiveAt?.toISOString(), row.invoiceNumber, row.client?.companyName, row.kind,
    row.paymentMethod, row.currency, row.signedMinor, row.referenceNumber, String(row.paymentId),
  ]);
  return lines.map(line => line.map(csvCell).join(',')).join('\r\n');
}

export async function outstandingInvoices(workspaceId: Types.ObjectId, q: Query) {
  const today = new Date(await financeToday(workspaceId));
  const filters: Fields = {};
  if (q.aging) {
    const ages: Record<string, unknown> = {
      upcoming: { $lt: 0 }, today: 0, overdue: { $gt: 0 },
      '1-30': { $gte: 1, $lte: 30 }, '31-60': { $gte: 31, $lte: 60 },
      '61-90': { $gte: 61, $lte: 90 }, '91+': { $gte: 91 },
    };
    if (typeof q.aging !== 'string' || !Object.prototype.hasOwnProperty.call(ages, q.aging)) throw invalidFilter('Choose a valid aging filter.');
    filters.daysPastDue = ages[q.aging];
  }
  const [result = { items: [], count: [], totals: [], aging: [] }] = await Invoice.aggregate([
    { $match: { ...scope(q, workspaceId), status: { $in: collectibleStatuses }, amountDue: { $gt: 0 } } },
    { $project: { workspaceId: 1, clientId: 1, invoiceNumber: 1, status: 1, dueDate: 1, invoiceDate: 1, currency: 1, grandTotal: 1, amountDue: 1, amountPaid: 1 } },
    { $set: {
      daysPastDue: { $dateDiff: { startDate: '$dueDate', endDate: today, unit: 'day', timezone: 'UTC' } },
      settlement: { $cond: [{ $gt: ['$amountPaid', 0] }, 'Partially paid', 'Unpaid'] },
      dueMinor: { $round: [{ $multiply: ['$amountDue', currencyUnitExpression('$currency')] }, 0] },
      totalMinor: { $round: [{ $multiply: ['$grandTotal', currencyUnitExpression('$currency')] }, 0] },
      paidMinor: { $round: [{ $multiply: [{ $ifNull: ['$amountPaid', 0] }, currencyUnitExpression('$currency')] }, 0] },
    } },
    ...(Object.keys(filters).length ? [{ $match: filters }] : []),
    ...clientLookup(), ...search(q, ['invoiceNumber', 'client.companyName', 'client.contactName']),
    { $facet: {
      items: [{ $sort: { dueDate: 1, _id: 1 } }, ...paging(q)],
      count: [{ $count: 'total' }],
      // How much each customer still owes us: open invoices, what was billed, what they have paid, what is left.
      byClient: [{ $group: {
        _id: { currency: '$currency', clientId: '$clientId' }, client: { $first: '$client' },
        invoices: { $sum: 1 }, invoicedMinor: { $sum: '$totalMinor' }, paidMinor: { $sum: '$paidMinor' },
        outstandingMinor: { $sum: '$dueMinor' },
        overdueMinor: { $sum: { $cond: [{ $gt: ['$daysPastDue', 0] }, '$dueMinor', 0] } },
        oldestDueDate: { $min: '$dueDate' },
      } }, { $sort: { outstandingMinor: -1, _id: 1 } }, { $limit: 100 }],
      aging: [{ $group: {
        _id: { currency: '$currency', bucket: { $switch: {
          branches: [
            { case: { $lt: ['$daysPastDue', 0] }, then: 'upcoming' },
            { case: { $eq: ['$daysPastDue', 0] }, then: 'today' },
            { case: { $lte: ['$daysPastDue', 30] }, then: '1-30' },
            { case: { $lte: ['$daysPastDue', 60] }, then: '31-60' },
            { case: { $lte: ['$daysPastDue', 90] }, then: '61-90' },
          ], default: '91+',
        } } },
        count: { $sum: 1 }, amountMinor: { $sum: '$dueMinor' },
      } }],
      totals: [{ $group: {
        _id: '$currency', outstanding: { $sum: '$dueMinor' },
        overdue: { $sum: { $cond: [{ $gt: ['$daysPastDue', 0] }, '$dueMinor', 0] } },
        overdueCount: { $sum: { $cond: [{ $gt: ['$daysPastDue', 0] }, 1, 0] } },
      } }, { $sort: { _id: 1 } }],
    } },
  ]).allowDiskUse(true);
  return { items: result.items, totals: result.totals, aging: result.aging, byClient: result.byClient ?? [], total: result.count[0]?.total || 0, asOf: today, ...pageOptions(q) };
}

/**
 * Payment Collections: how much money we have COLLECTED, per customer (and currency).
 * Built from the same ledger entries as All Transactions, so the numbers always agree with it:
 * gross receipts, void corrections and refunds roll up to the net amount actually collected.
 * Accepts the transaction filters (search, currency, method, from, to).
 */
export async function collectionsReport(workspaceId: Types.ObjectId, q: Query) {
  const [result = { items: [], count: [], totals: [] }] = await Invoice.aggregate([
    ...transactionStages(workspaceId, q),
    { $group: {
      _id: { currency: '$currency', clientId: '$clientId' }, client: { $first: '$client' },
      receipt: { $sum: { $cond: [{ $eq: ['$kind', 'receipt'] }, '$amountMinor', 0] } },
      void: { $sum: { $cond: [{ $eq: ['$kind', 'void'] }, '$amountMinor', 0] } },
      refund: { $sum: { $cond: [{ $eq: ['$kind', 'refund'] }, '$amountMinor', 0] } },
      net: { $sum: '$signedMinor' },
      payments: { $sum: { $cond: [{ $eq: ['$kind', 'receipt'] }, 1, 0] } },
      invoiceIds: { $addToSet: '$invoiceId' },
      lastPaymentAt: { $max: { $cond: [{ $eq: ['$kind', 'receipt'] }, '$effectiveAt', null] } },
    } },
    { $match: { receipt: { $gt: 0 } } },
    { $project: {
      _id: { $concat: ['$_id.currency', ':', { $toString: '$_id.clientId' }] },
      currency: '$_id.currency', clientId: '$_id.clientId', client: 1,
      receipt: 1, void: 1, refund: 1, net: 1, payments: 1, lastPaymentAt: 1, invoices: { $size: '$invoiceIds' },
    } },
    { $facet: {
      items: [{ $sort: { net: -1, _id: 1 } }, ...paging(q)],
      count: [{ $count: 'total' }],
      totals: [{ $group: { _id: '$currency',
        receipt: { $sum: '$receipt' }, void: { $sum: '$void' }, refund: { $sum: '$refund' }, net: { $sum: '$net' },
      } }, { $sort: { _id: 1 } }],
    } },
  ]).allowDiskUse(true);
  return { items: result.items, totals: result.totals, total: result.count[0]?.total || 0, ...pageOptions(q) };
}

export async function collectionSummary(workspaceId: Types.ObjectId) {
  const [movements, invoices] = await Promise.all([
    Invoice.aggregate([...transactionStages(workspaceId, {}), ...transactionTotals]).allowDiskUse(true),
    outstandingInvoices(workspaceId, { limit: '1' }),
  ]);
  return { movements, outstanding: invoices.totals, asOf: invoices.asOf };
}

export async function refundRequests(workspaceId: Types.ObjectId, q: Query) {
  const [result = { items: [], count: [], totals: [] }] = await Invoice.aggregate([
    { $match: scope(q, workspaceId) },
    { $project: {
      workspaceId: 1, clientId: 1, invoiceNumber: 1, currency: 1, entries: '$financeEntries',
      requests: { $filter: { input: '$financeEntries', as: 'entry', cond: { $eq: ['$$entry.kind', 'refund_request'] } } },
    } },
    { $unwind: '$requests' },
    { $set: {
      outcome: { $first: { $filter: { input: '$entries', as: 'entry', cond: { $eq: ['$$entry.refundId', '$requests._id'] } } } },
    } },
    { $project: {
      _id: '$requests._id', invoiceId: '$_id', workspaceId: 1, clientId: 1, invoiceNumber: 1, currency: 1,
      paymentId: '$requests.paymentId', amountMinor: '$requests.amountMinor', reason: '$requests.reason',
      requestedAt: '$requests.recordedAt', recordedAt: '$outcome.recordedAt', referenceNumber: '$outcome.referenceNumber',
      decisionReason: '$outcome.reason',
      status: { $switch: {
        branches: [
          { case: { $eq: ['$outcome.kind', 'refund'] }, then: 'Succeeded' },
          { case: { $eq: ['$outcome.kind', 'refund_rejected'] }, then: 'Rejected' },
        ], default: 'Requested',
      } },
    } },
    ...clientLookup(), ...search(q, ['invoiceNumber', 'client.companyName', 'referenceNumber']),
    { $facet: {
      items: [{ $sort: { requestedAt: -1, _id: -1 } }, ...paging(q)],
      count: [{ $count: 'total' }],
    } },
  ]).allowDiskUse(true);
  return { items: result.items, total: result.count[0]?.total || 0, ...pageOptions(q) };
}
