import { Request } from 'express';
import { Model, PipelineStage, Types } from 'mongoose';
import Client from '../../models/Client';
import Expense from '../../models/Expense';
import ExpenseCategory from '../../models/ExpenseCategory';
import ExpenseVendor from '../../models/ExpenseVendor';
import { BankStatement } from '../../models/Banking';
import { cashFlowReport } from './cashFlow';
import Invoice from '../../models/Invoice';
import { CURRENCIES } from '../../models/User';
import { financeCalendar } from './dates';
import { collectibleStatuses, currencyFactor, FinanceError, financeDate, currencyUnitExpression } from './ledger';
import { csvCell, pageOptions, transactionStages } from './reports';

const datasets = ['sales', 'collections', 'expenses', 'receivables'] as const;
const detailReports = [...datasets, 'profit-and-loss', 'accounts-payable'] as const;
type Dataset = typeof detailReports[number];
type Query = Request['query'];

const descriptions: Record<Dataset, string> = {
  sales: 'Issue date and reversal date. Legacy open or paid invoices without an issue timestamp use their invoice date. Legacy closed invoices without issue evidence are excluded.',
  collections: 'Customer receipt, refund and receipt correction dates. Amounts represent CRM payment records.',
  expenses: 'Expense date and current workflow status. Draft, rejected and cancelled claims are excluded.',
  receivables: 'Current open invoice balances. Aging uses the workspace date and invoice due dates.',
  'profit-and-loss': 'CRM management report by period and currency. Issued sales less sales tax and reversals, minus approved expenses including expense tax. Period-end adjustments require a separate accounting ledger.',
  'accounts-payable': 'Current approved company expenses linked to vendors, less payments recorded against those expenses. Aging uses the vendor due date.',
};

const invalid = (message: string) => new FinanceError(422, 'INVALID_REPORT_FILTER', message);
const sum = (field: string) => ({ $sum: { $ifNull: [field, 0] } });
const toMinor = (value: unknown) => ({
  $round: [{ $multiply: [{ $ifNull: [value, 0] }, currencyUnitExpression('$currency')] }, 0],
});

async function reportContext(workspaceId: Types.ObjectId, query: Query, cash = false) {
  const { today, timeZone } = await financeCalendar(workspaceId);
  function readDay(value: unknown, name: string, fallback: string) {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid(`${name} must use YYYY-MM-DD.`);
    return financeDate(value, name).toISOString().slice(0, 10);
  }
  const latest = cash && query.from === undefined && query.to === undefined
    ? await BankStatement.findOne({ workspaceId, status: 'committed', periodStatus: 'finalized', end: { $lte: today },
      ...(typeof query.currency === 'string' ? { currency: CURRENCIES.find(code => code === query.currency) ?? { $in: [] } } : {}) }).sort({ end: -1, start: -1 }).select('start end').lean()
    : null;
  const from = readDay(query.from, 'Start date', latest?.start || `${today.slice(0, 7)}-01`);
  const to = readDay(query.to, 'End date', latest?.end || today);
  if (from > to || to > today) throw invalid('Choose a date range ending on or before today.');
  const currency = query.currency;
  if (currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))) {
    throw invalid('Choose a valid three-letter currency code.');
  }
  return { workspaceId, today, timeZone, from, to, currency };
}

type Context = Awaited<ReturnType<typeof reportContext>>;

function dateKey(field: string | Record<string, unknown>, timeZone: string, preserveDateOnly = true) {
  const utc = { $dateToString: { date: field, format: '%Y-%m-%d', timezone: 'UTC' } };
  const local = { $dateToString: { date: field, format: '%Y-%m-%d', timezone: timeZone } };
  return preserveDateOnly ? { $cond: [
    { $eq: [field, { $dateTrunc: { date: field, unit: 'day', timezone: 'UTC' } }] },
    utc, local,
  ] } : local;
}

const agingBucket = { $switch: { branches: [
        { case: { $eq: [{ $ifNull: ['$date', null] }, null] }, then: 'No due date' },
        { case: { $lte: ['$daysPastDue', 0] }, then: 'Current' },
        { case: { $lte: ['$daysPastDue', 30] }, then: '1–30' },
        { case: { $lte: ['$daysPastDue', 60] }, then: '31–60' },
        { case: { $lte: ['$daysPastDue', 90] }, then: '61–90' },
      ], default: '91+' } };

function expenseCategoryLookup(workspaceId: Types.ObjectId): PipelineStage.Lookup[] {
  return [{ $lookup: {
      from: ExpenseCategory.collection.name, let: { categoryId: '$categoryId' },
      pipeline: [{ $match: { workspaceId, $expr: { $eq: ['$_id', '$$categoryId'] } } }, { $project: { name: 1 } }],
      as: 'categories',
    } }];
}

const isCurrentBalance = (name: string) => name === 'receivables' || name === 'accounts-payable';

function stages(dataset: Dataset, ctx: Context): PipelineStage[] {
  const { workspaceId, timeZone, from, to, today, currency } = ctx;
  const scope = { workspaceId, ...(currency ? { currency } : {}) };
  const inPeriod = { $match: { date: { $gte: from, $lte: to } } };
  if (dataset === 'collections') return [
    ...transactionStages(workspaceId, currency ? { currency } : {}),
    { $set: { date: dateKey('$effectiveAt', timeZone) } },
    inPeriod,
    { $project: {
      date: 1, currency: 1, kind: 1, sourceId: '$invoiceId', reference: '$invoiceNumber',
      counterparty: { $ifNull: ['$client.companyName', '$client.contactName'] }, amountMinor: '$signedMinor',
    } },
  ];
  if (dataset === 'profit-and-loss') return [
    ...stages('sales', ctx),
    { $set: { reportKind: 'sales', amountMinor: { $subtract: ['$amountMinor', '$taxMinor'] } } },
    { $unionWith: { coll: Expense.collection.name, pipeline: [
      { $match: { ...scope, isDeleted: false, status: 'APPROVED' } },
      { $set: { date: dateKey('$expenseDate', timeZone), currency: { $ifNull: ['$currency', 'INR'] } } },
      inPeriod,
      ...expenseCategoryLookup(workspaceId),
      { $project: {
        sourceId: '$_id', reference: '$expenseNumber', date: 1, currency: 1, kind: '$status',
        reportKind: { $literal: 'expenses' }, category: { $first: '$categories.name' },
        amountMinor: { $multiply: [-1, toMinor({ $ifNull: ['$approvedAmount', '$totalAmount'] })] },
      } },
    ] } },
  ];
  if (dataset === 'accounts-payable') return [
    { $match: { ...scope, isDeleted: false, status: 'APPROVED', expenseType: 'COMPANY',
      vendorId: { $type: 'objectId' }, paymentStatus: { $in: ['PENDING', 'PROCESSING', 'FAILED', 'CANCELLED'] } } },
    { $set: {
      date: dateKey('$vendorDueDate', timeZone), currency: { $ifNull: ['$currency', 'INR'] },
    } },
    { $set: {
      amountMinor: { $subtract: [toMinor({ $ifNull: ['$approvedAmount', '$totalAmount'] }), { $ifNull: ['$vendorPaidMinor', 0] }] },
      daysPastDue: { $dateDiff: {
        startDate: { $dateFromString: { dateString: '$date' } }, endDate: new Date(today), unit: 'day',
      } },
    } },
    { $match: { amountMinor: { $gt: 0 } } },
    { $lookup: {
      from: ExpenseVendor.collection.name, let: { vendorId: '$vendorId' },
      pipeline: [{ $match: { workspaceId, $expr: { $eq: ['$_id', '$$vendorId'] } } }, { $project: { name: 1 } }],
      as: 'vendors',
    } },
    { $project: {
      sourceId: '$_id', reference: { $ifNull: ['$invoiceNumber', '$expenseNumber'] }, currency: 1, date: 1,
      counterparty: { $first: '$vendors.name' }, kind: '$paymentStatus', paidMinor: { $ifNull: ['$vendorPaidMinor', 0] },
      amountMinor: 1, overdueMinor: { $cond: [{ $gt: ['$daysPastDue', 0] }, '$amountMinor', 0] }, bucket: agingBucket,
    } },
  ];
  if (dataset === 'expenses') return [
    { $match: { ...scope, isDeleted: false, status: { $nin: ['DRAFT', 'REJECTED', 'CANCELLED'] } } },
    { $set: { date: dateKey('$expenseDate', timeZone), currency: { $ifNull: ['$currency', 'INR'] } } },
    inPeriod,
    ...expenseCategoryLookup(workspaceId),
    { $project: {
      sourceId: '$_id', reference: '$expenseNumber', date: 1, currency: 1, kind: '$status',
      category: { $first: '$categories.name' }, amountMinor: toMinor('$totalAmount'), taxMinor: toMinor('$taxAmount'),
    } },
  ];

  const client: PipelineStage = { $lookup: {
    from: Client.collection.name, let: { clientId: '$clientId' },
    pipeline: [{ $match: { workspaceId, $expr: { $eq: ['$_id', '$$clientId'] } } },
      { $project: { name: { $ifNull: ['$companyName', '$contactName'] } } }],
    as: 'customers',
  } };

  if (dataset === 'receivables') return [
    { $match: { ...scope, status: { $in: collectibleStatuses }, amountDue: { $gt: 0 } } },
    { $set: { date: dateKey('$dueDate', timeZone), currency: { $ifNull: ['$currency', 'INR'] } } },
    client,
    { $set: { daysPastDue: { $dateDiff: {
      startDate: { $dateFromString: { dateString: '$date' } }, endDate: new Date(today), unit: 'day',
    } } } },
    { $project: {
      sourceId: '$_id', reference: '$invoiceNumber', date: 1, currency: 1, daysPastDue: 1,
      kind: '$status', counterparty: { $first: '$customers.name' }, amountMinor: toMinor('$amountDue'),
      overdueMinor: { $cond: [{ $gt: ['$daysPastDue', 0] }, toMinor('$amountDue'), 0] },
      bucket: agingBucket,
    } },
  ];

  return [
    { $match: { ...scope, $or: [
      { sentAt: { $type: 'date' } }, { status: { $in: [...collectibleStatuses, 'Paid'] } },
    ] } },
    { $set: {
      currency: { $ifNull: ['$currency', 'INR'] },
      events: [
        { kind: 'Issued', date: { $ifNull: [dateKey('$sentAt', timeZone, false), dateKey('$invoiceDate', timeZone)] }, sign: 1 },
        { kind: 'Reversal', date: dateKey({ $ifNull: ['$voidedAt', '$cancelledAt'] }, timeZone, false), sign: -1 },
      ],
    } },
    { $unwind: '$events' },
    { $set: { date: '$events.date' } },
    inPeriod,
    client,
    { $project: {
      _id: { $concat: [{ $toString: '$_id' }, ':', '$events.kind'] },
      sourceId: '$_id', reference: '$invoiceNumber', date: 1, currency: 1, kind: '$events.kind',
      counterparty: { $first: '$customers.name' },
      amountMinor: { $multiply: ['$events.sign', toMinor('$grandTotal')] },
      taxMinor: { $multiply: ['$events.sign', toMinor('$totalTax')] },
    } },
  ];
}

const order: PipelineStage.Sort = { $sort: { date: -1, _id: -1 } };

async function aggregate(dataset: Dataset, ctx: Context, tail: PipelineStage[]) {
  const model: Model<any> = dataset === 'expenses' || dataset === 'accounts-payable' ? Expense : Invoice;
  return model.aggregate([...stages(dataset, ctx), ...tail]).allowDiskUse(true);
}

const totals: PipelineStage.FacetPipelineStage[] = [
  { $group: { _id: '$currency', count: { $sum: 1 }, amountMinor: sum('$amountMinor'),
    taxMinor: sum('$taxMinor'), overdueMinor: sum('$overdueMinor'),
    receiptsMinor: { $sum: { $cond: [{ $eq: ['$kind', 'receipt'] }, '$amountMinor', 0] } },
    revenueMinor: { $sum: { $cond: [{ $eq: ['$reportKind', 'sales'] }, '$amountMinor', 0] } },
    expenseMinor: { $sum: { $cond: [{ $eq: ['$reportKind', 'expenses'] }, { $multiply: [-1, '$amountMinor'] }, 0] } },
    refundsMinor: { $sum: { $cond: [{ $eq: ['$kind', 'refund'] }, '$amountMinor', 0] } },
    correctionsMinor: { $sum: { $cond: [{ $eq: ['$kind', 'void'] }, '$amountMinor', 0] } },
  } },
  { $sort: { _id: 1 } },
];

function isDataset(value: string): value is Dataset {
  return (detailReports as readonly string[]).includes(value);
}

export async function financialReport(workspaceId: Types.ObjectId, name: string, query: Query) {
  if (name !== 'summary' && name !== 'cash-flow' && !isDataset(name)) throw new FinanceError(404, 'REPORT_NOT_FOUND', 'Report not found.');
  if (isCurrentBalance(name) && (query.from !== undefined || query.to !== undefined || query.asOf !== undefined)) {
    throw invalid('Balance reports use the current workspace date.');
  }
  const ctx = await reportContext(workspaceId, query, name === 'cash-flow');
  const { today, timeZone, from, to, currency } = ctx;
  const metadata = { asOf: today, timeZone, from, to, currency: currency || null };
  if (name === 'cash-flow') {
    return { available: true, ...metadata,
      basis: 'Finalized bank statement activity by account. Transfers are shown per account. Unclassified activity is listed separately.',
      ...await cashFlowReport(workspaceId, from, to, currency),
    };
  }
  if (name === 'summary') {
    const figures = await Promise.all(datasets.map(async dataset => ({
      dataset, totals: await aggregate(dataset, ctx, totals), basis: descriptions[dataset],
    })));
    return { available: true, ...metadata, figures, unavailable: {} };
  }
  const { page, limit } = pageOptions(query);
  const [result] = await aggregate(name, ctx, [{
    $facet: {
      totals,
      items: [order, { $skip: (page - 1) * limit }, { $limit: limit }],
      count: [{ $count: 'total' }],
      ...(isCurrentBalance(name) || name === 'expenses' ? { breakdown: [
        { $group: { _id: { currency: '$currency', label: isCurrentBalance(name) ? '$bucket' : '$kind' },
          amountMinor: sum('$amountMinor'), count: { $sum: 1 } } }, { $sort: { '_id.currency': 1, '_id.label': 1 } },
      ] } : {}),
    },
  }]);
  return { available: true, ...metadata, basis: descriptions[name], page, limit,
    items: result.items, totals: result.totals, breakdown: result.breakdown || [], total: result.count[0]?.total || 0 };
}

async function exportDetails(name: Dataset, ctx: Context) {
  const rows = await aggregate(name, ctx, [order, { $limit: 10001 }]);
  if (rows.length > 10000) throw invalid('Narrow the export to 10,000 rows or fewer.');
  return rows;
}

export async function financialReportCsv(workspaceId: Types.ObjectId, name: string, query: Query) {
  if (name === 'cash-flow') {
    const report = await financialReport(workspaceId, name, query);
    if (!('accounts' in report) || !report.accounts) throw new FinanceError(404, 'REPORT_NOT_FOUND', 'Cash flow is unavailable.');
    return [['Account', 'Currency', 'From', 'To', 'Activity', 'Opening (minor units)', 'Inflow (minor units)',
      'Outflow (minor units)', 'Net (minor units)', 'Closing (minor units)'],
    ...report.accounts.flatMap(account => [
      [account.label, account.currency, report.from, report.to, 'Total', account.openingMinor, account.inflowMinor,
        account.outflowMinor, account.inflowMinor - account.outflowMinor, account.closingMinor],
      ...account.items.map(line => [account.label, account.currency, report.from, report.to, `${line.activity} / ${line.category}`, '',
        line.inflowMinor, line.outflowMinor, line.amountMinor, '']),
    ]),
    ...(report.missing ?? []).map(account => [account.label, account.currency, report.from, report.to, 'Missing finalized coverage']),
    ].map(row => row.map(csvCell).join(',')).join('\r\n');
  }
  if (!isDataset(name)) throw new FinanceError(404, 'REPORT_NOT_FOUND', 'Detail export is unavailable for this report.');
  if (isCurrentBalance(name) && (query.from !== undefined || query.to !== undefined || query.asOf !== undefined)) {
    throw invalid('Balance reports use the current workspace date.');
  }
  const ctx = await reportContext(workspaceId, query);
  const rows = await exportDetails(name, ctx);
  return [
    ['Reference', 'Counterparty', 'Date', 'Type or status', 'Currency', 'Amount (minor units)', 'Tax (minor units)',
      'Age bucket', 'Category', 'Source ID', 'From', 'To', 'As of', 'Timezone', 'Basis',
      ...(name === 'accounts-payable' ? ['Paid (minor units)'] : [])],
    ...rows.map(row => [row.reference, row.counterparty, row.date, row.reportKind ? `${row.reportKind} / ${row.kind}` : row.kind, row.currency, row.amountMinor,
      row.taxMinor, row.bucket, row.category, row.sourceId,
      isCurrentBalance(name) ? '' : ctx.from, isCurrentBalance(name) ? '' : ctx.to, ctx.today, ctx.timeZone, descriptions[name],
      ...(name === 'accounts-payable' ? [row.paidMinor] : [])]),
  ].map(row => row.map(csvCell).join(',')).join('\r\n');
}

type ExportCell = string | number;
export type FinancialReportTable = {
  title: string;
  header: string[];
  rows: ExportCell[][];
  firstNumericColumn?: number;
};
export type FinancialReportExport = { title: string; period: string; currency: string; tables: FinancialReportTable[] };

const reportTitles = {
  summary: 'Financial Summary', sales: 'Invoiced Sales', collections: 'Customer Collections',
  expenses: 'Expense Report', receivables: 'Accounts Receivable', 'profit-and-loss': 'Profit & Loss',
  'cash-flow': 'Cash Flow Statement', 'accounts-payable': 'Accounts Payable',
};

const exportMetrics: Record<Dataset, Array<[string, string]>> = {
  sales: [['Sales before tax', 'netSalesMinor'], ['Invoice tax', 'taxMinor'], ['Gross billings', 'amountMinor']],
  collections: [['Net collections', 'amountMinor'], ['Receipts', 'receiptsMinor'], ['Refunds', 'refundsMinor'], ['Receipt corrections', 'correctionsMinor']],
  expenses: [['Expense activity', 'amountMinor'], ['Included tax', 'taxMinor']],
  receivables: [['Open receivables', 'amountMinor'], ['Overdue', 'overdueMinor']],
  'profit-and-loss': [['Net sales', 'revenueMinor'], ['Approved expenses', 'expenseMinor'], ['Profit / loss', 'amountMinor']],
  'accounts-payable': [['Open vendor balances', 'amountMinor'], ['Overdue', 'overdueMinor']],
};

function exportAmount(value: number, currency: string) {
  return value / currencyFactor(currency);
}

function exportTotals(dataset: Dataset, rows: Array<{ _id: string } & Record<string, unknown>>): FinancialReportTable {
  return {
    title: reportTitles[dataset] + ' Totals', header: ['Currency', 'Metric', 'Amount'], firstNumericColumn: 2,
    rows: rows.flatMap(row => exportMetrics[dataset].map(([label, field]) => [
      row._id, label, exportAmount(field === 'netSalesMinor'
        ? Number(row.amountMinor) - Number(row.taxMinor) : Number(row[field]), row._id),
    ])),
  };
}

export async function financialReportExport(workspaceId: Types.ObjectId, name: string, query: Query): Promise<FinancialReportExport> {
  if (name !== 'summary' && name !== 'cash-flow' && !isDataset(name)) {
    throw new FinanceError(404, 'REPORT_NOT_FOUND', 'Report not found.');
  }
  if (isCurrentBalance(name) && (query.from !== undefined || query.to !== undefined || query.asOf !== undefined)) {
    throw invalid('Balance reports use the current workspace date.');
  }
  const ctx = await reportContext(workspaceId, query, name === 'cash-flow');
  const { from, to, today, timeZone, currency } = ctx;
  const period = isCurrentBalance(name) ? `As of ${today} · ${timeZone}` : `${from} to ${to} · ${timeZone}`;
  const metadata = { title: reportTitles[name], period, currency: currency ?? 'All currencies' };
  if (name === 'summary') {
    const tables = await Promise.all(datasets.map(async dataset =>
      exportTotals(dataset, await aggregate(dataset, ctx, totals))));
    return { ...metadata, tables };
  }
  if (name === 'cash-flow') {
    const { accounts, missing } = await cashFlowReport(workspaceId, from, to, currency);
    const accountLabel = (account: { label: string; lastFour: string }) => `${account.label} (ending ${account.lastFour})`;
    return { ...metadata, tables: [
      { title: 'Account balances', header: ['Account', 'Currency', 'Opening', 'Cash in', 'Cash out', 'Net', 'Closing'],
        firstNumericColumn: 2, rows: accounts.map(account => [accountLabel(account), account.currency,
          ...[account.openingMinor, account.inflowMinor, account.outflowMinor,
            account.inflowMinor - account.outflowMinor, account.closingMinor].map(value => exportAmount(value, account.currency))]) },
      { title: 'Cash activity', header: ['Account', 'Currency', 'Activity', 'Category', 'Cash in', 'Cash out', 'Net'],
        firstNumericColumn: 4, rows: accounts.flatMap(account => account.items.map(line => [accountLabel(account), account.currency,
          line.activity, line.category, ...[line.inflowMinor, line.outflowMinor, line.amountMinor].map(value => exportAmount(value, account.currency))])) },
      ...(missing.length ? [{ title: 'Missing finalized coverage', header: ['Account', 'Currency'],
        rows: missing.map(account => [accountLabel(account), account.currency]) }] : []),
    ] };
  }

  const items = await exportDetails(name, ctx);
  const totalRows = await aggregate(name, ctx, totals);
  const aging = isCurrentBalance(name);
  const payable = name === 'accounts-payable';
  const tax = name === 'sales' || name === 'expenses';
  const header = [aging ? 'Due date' : 'Date', 'Reference',
    payable ? 'Vendor' : name === 'expenses' ? 'Category' : name === 'profit-and-loss' ? 'Customer / category' : 'Customer',
    aging ? 'Aging' : 'Type or status', 'Currency', payable ? 'Outstanding' : 'Amount'];
  if (payable) header.push('Paid');
  if (tax) header.push('Included tax');
  const rows = items.map(row => [
    row.date ?? '', row.reference ?? '', row.category || row.counterparty || '',
    (aging ? row.bucket : row.reportKind === 'expenses' ? 'Expense' : row.kind) ?? '',
    row.currency, exportAmount(row.amountMinor, row.currency),
    ...(payable ? [exportAmount(row.paidMinor, row.currency)] : []),
    ...(tax ? [exportAmount(row.taxMinor, row.currency)] : []),
  ]);
  return { ...metadata, tables: [
    exportTotals(name, totalRows),
    { title: 'Details', header, rows, firstNumericColumn: 5 },
  ] };
}
