import assert from 'node:assert/strict';
import test from 'node:test';
import { Types } from 'mongoose';
import { BankAccount, BankDecision, BankStatement } from '../src/models/Banking';
import { MeetingSettings } from '../src/models/Meetings';
import { bankCashMovement, coversCashPeriod, cashFlowReport } from '../src/services/finance/cashFlow';
import { FinanceConfiguration, getFinanceSettings, validateExtendedFinanceSettings } from '../src/services/finance/configuration';
import { financialReport, financialReportExport } from '../src/services/finance/financialReports';
import { renderFinancialReportPdf } from '../src/services/finance/financialReportPdf';
import Expense from '../src/models/Expense';
import Invoice from '../src/models/Invoice';

const workspaceId = new Types.ObjectId();
const period = (start: string, end: string, openingMinor: number, closingMinor: number) => ({
  _id: new Types.ObjectId(), periodVersion: 1, start, end, openingMinor, closingMinor,
});

test('cash movement reconciles from the actual opening balance and keeps unmatched activity separate', () => {
  const rows = [
    { _id: new Types.ObjectId(), bookingDate: '2026-12-01', signedMinor: 500000 },
    { _id: new Types.ObjectId(), bookingDate: '2026-12-02', signedMinor: 600000 },
    { _id: new Types.ObjectId(), bookingDate: '2026-12-03', signedMinor: -200000 },
    { _id: new Types.ObjectId(), bookingDate: '2026-12-04', signedMinor: 150000 },
  ];
  const report = bankCashMovement(rows, 0, '2026-12-02', '2026-12-03',
    row => row === rows[1] ? 'Customer payment' : 'Other');
  assert.equal(report.openingMinor, 500000);
  assert.equal(report.inflowMinor, 600000);
  assert.equal(report.outflowMinor, 200000);
  assert.equal(report.closingMinor, 900000);
  assert.deepEqual(report.items.map(row => row.activity), ['Operating', 'Unclassified']);
});

test('cash periods require uninterrupted dates and carried opening balances', () => {
  const first = period('2026-11-01', '2026-11-30', 0, 500000);
  const next = period('2026-12-01', '2026-12-16', 500000, 900000);
  assert(coversCashPeriod([first, next], '2026-11-15', '2026-12-16'));
  assert(!coversCashPeriod([first, { ...next, start: '2026-12-02' }], '2026-11-15', '2026-12-16'));
  assert(!coversCashPeriod([first, { ...next, openingMinor: 400000 }], '2026-11-15', '2026-12-16'));
  assert(!coversCashPeriod([first, next], '2026-11-15', '2026-12-17'));
});

test('cash statement report counts only finalized bank rows in the workspace', async t => {
  const accountId = new Types.ObjectId();
  const retained = period('2026-12-01', '2026-12-17', 500000, 900000);
  const payment = new Types.ObjectId();
  const expense = new Types.ObjectId();
  const query = (value: unknown) => {
    const result = { select: () => result, sort: () => result, lean: async () => value };
    return result;
  };
  t.mock.method(BankAccount, 'find', (filter: { workspaceId: unknown }) => {
    assert.equal(filter.workspaceId, workspaceId);
    return query([{ _id: accountId, currency: 'INR', label: 'Operating', lastFour: '1234' }]);
  });
  t.mock.method(BankStatement, 'find', (filter: { accountId: unknown; periodStatus: string }) => {
    assert.equal(filter.accountId, accountId);
    assert.equal(filter.periodStatus, 'finalized');
    return query([retained]);
  });
  t.mock.method(BankStatement, 'findOne', () => query({ rows: [
    { _id: payment, bookingDate: '2026-12-10', signedMinor: 600000 },
    { _id: expense, bookingDate: '2026-12-11', signedMinor: -200000 },
  ] }));
  t.mock.method(BankDecision, 'find', () => query([
    { rowId: payment, kind: 'match', sourceKind: 'receipt' },
    { rowId: expense, kind: 'exception', category: 'Expense' },
  ]));
  t.mock.method(BankStatement, 'countDocuments', async () => 1);
  const report = await cashFlowReport(workspaceId, '2026-12-01', '2026-12-17', 'INR');
  assert.equal(report.accounts[0].closingMinor, 900000);
  assert.equal(report.missing.length, 0);
});

test('profit and payable report APIs return detail and totals from scoped pipelines', async t => {
  const query = { select: () => query, lean: async () => null };
  t.mock.method(MeetingSettings, 'findOne', () => query);
  t.mock.method(Invoice, 'aggregate', (pipeline: object[]) => {
    assert.ok(pipeline.some(stage => '$unionWith' in stage));
    return { allowDiskUse: async () => [{ items: [], totals: [{ amountMinor: 600000 }], count: [] }] };
  });
  t.mock.method(Expense, 'aggregate', (pipeline: unknown[]) => {
    const stage = pipeline[0] as { $match: { expenseType: string; workspaceId: unknown } };
    assert.equal(stage.$match.workspaceId, workspaceId);
    assert.equal(stage.$match.expenseType, 'COMPANY');
    assert.match(JSON.stringify(pipeline), /vendorPaidMinor/);
    return { allowDiskUse: async () => [{ items: [{ amountMinor: 500000 }], totals: [], count: [{ total: 1 }] }] };
  });
  const pl = await financialReport(workspaceId, 'profit-and-loss', {});
  const ap = await financialReport(workspaceId, 'accounts-payable', {});
  assert('totals' in pl && pl.totals[0].amountMinor === 600000);
  assert('items' in ap && ap.items[0].amountMinor === 500000);
});

test('finance settings preserve payment defaults and ignore retired admin flags', async t => {
  let saved: object | null = { adminReports: false, adminCollections: false, adminBanking: false };
  t.mock.method(FinanceConfiguration, 'findOne', () => ({ select: () => ({ lean: async () => saved }) }));
  const defaults = await getFinanceSettings(workspaceId);
  assert.equal(defaults.invoiceDueDays, 15);
  assert.equal('adminReports' in defaults, false);

  const settings = { invoiceDueDays: 30, defaultPaymentMethod: 'UPI', requirePaymentReference: true };
  saved = validateExtendedFinanceSettings({ ...settings, adminReports: false }, defaults);
  assert.deepEqual(saved, settings);
  assert.throws(() => validateExtendedFinanceSettings({ invoiceDueDays: -1 }, defaults), /due days/);
});

test('vendor payments support partial settlement, replay, and reject overpayment', async t => {
  const { default: express } = await import('express');
  const { default: request } = await import('supertest');
  const { markReimbursementPaid } = await import('../src/controllers/expenses');
  const { default: User } = await import('../src/models/User');
  const fixture = {
    _id: new Types.ObjectId(), workspaceId, vendorId: new Types.ObjectId(), expenseType: 'COMPANY',
    status: 'APPROVED', paymentStatus: 'PENDING', currency: 'INR', approvedAmount: 8000,
    vendorPaidMinor: undefined as number | undefined,
    vendorPayments: [] as { amountMinor: number; reference: string }[],
  };
  const expense = { ...fixture, toObject: () => fixture };
  t.mock.method(Expense, 'findOne', async () => Object.assign(expense, fixture));
  t.mock.method(User, 'findById', () => ({ select: () => ({ lean: async () => ({ name: 'Owner' }) }) }));
  t.mock.method(Expense, 'findOneAndUpdate', (filter: { vendorPaidMinor: unknown }, update: {
    $set: Partial<typeof fixture>; $push: { vendorPayments: typeof fixture.vendorPayments[number] };
  }) => {
    assert.deepEqual(filter.vendorPaidMinor, fixture.vendorPaidMinor ?? { $exists: false });
    Object.assign(fixture, update.$set);
    fixture.vendorPayments.push(update.$push.vendorPayments);
    return Promise.resolve(expense);
  });
  const app = express();
  app.use(express.json());
  app.post('/:id', (req, res) => {
    Object.assign(req, { workspaceId, userId: workspaceId, accountType: 'owner' });
    void markReimbursementPaid(req, res);
  });
  const payment = (amount: number, reference: string) => request(app).post('/' + fixture._id)
    .send({ paymentAmount: amount, paymentReference: reference });
  await payment(3000, 'UTR-1').expect(200);
  assert.equal(fixture.vendorPaidMinor, 300000);
  assert.equal(fixture.paymentStatus, 'PENDING');
  await payment(3000, 'UTR-1').expect(200);
  assert.equal(fixture.vendorPayments.length, 1);
  await payment(5001, 'UTR-2').expect(422);
  await payment(5000, 'UTR-2').expect(200);
  assert.equal(fixture.vendorPaidMinor, 800000);
  assert.equal(fixture.paymentStatus, 'PAID');
});

test('Excel and PDF export data matches report filters and includes every matching detail row', async t => {
  const query = { select: () => query, lean: async () => null };
  t.mock.method(MeetingSettings, 'findOne', () => query);
  t.mock.method(Expense, 'aggregate', (pipeline: Array<Record<string, unknown>>) => {
    assert.deepEqual((pipeline[0].$match as object), {
      workspaceId, currency: 'JPY', isDeleted: false, status: { $nin: ['DRAFT', 'REJECTED', 'CANCELLED'] },
    });
    assert.deepEqual(pipeline[2].$match, { date: { $gte: '2026-12-01', $lte: '2026-12-10' } });
    assert(!pipeline.some(stage => '$skip' in stage));
    return { allowDiskUse: async () => pipeline.some(stage => '$limit' in stage) ? [
      { reference: '=literal', currency: 'JPY', date: '2026-12-09', amountMinor: 12, taxMinor: 2, kind: 'APPROVED' },
      { reference: 'EXP-2', currency: 'JPY', date: '2026-12-08', amountMinor: 24, taxMinor: 4, kind: 'APPROVED' },
    ] : [{ _id: 'JPY', amountMinor: 36, taxMinor: 6 }] };
  });
  const report = await financialReportExport(workspaceId, 'expenses', {
    currency: 'JPY', from: '2026-12-01', to: '2026-12-10', page: '2', limit: '1',
  });
  assert.equal(report.currency, 'JPY');
  assert.deepEqual(report.tables[0].rows, [['JPY', 'Expense activity', 36], ['JPY', 'Included tax', 6]]);
  assert.equal(report.tables[1].rows.length, 2);
  assert.equal(report.tables[1].rows[0][1], '=literal');
  assert.equal(report.tables[1].rows[0][5], 12);

  const pdf = await renderFinancialReportPdf({
    ...report, tables: report.tables.map(table => ({ ...table, rows: Array.from({ length: 60 }, () => table.rows[0]) })),
  });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert((pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length > 2);
});

test('summary and cash flow exports keep separate totals and report missing coverage', async t => {
  const query = (value: unknown) => {
    const result = { select: () => result, sort: () => result, lean: async () => value };
    return result;
  };
  t.mock.method(MeetingSettings, 'findOne', () => query(null));
  const totals = [{ _id: 'INR', amountMinor: 1200, taxMinor: 200, receiptsMinor: 1500,
    refundsMinor: -300, correctionsMinor: 0, overdueMinor: 100 }];
  t.mock.method(Invoice, 'aggregate', () => ({ allowDiskUse: async () => totals }));
  t.mock.method(Expense, 'aggregate', () => ({ allowDiskUse: async () => totals }));
  const summary = await financialReportExport(workspaceId, 'summary', {});
  assert.equal(summary.tables.length, 4);
  assert.deepEqual(summary.tables[0].rows[0], ['INR', 'Sales before tax', 10]);

  t.mock.method(BankAccount, 'find', () => query([{ _id: new Types.ObjectId(), label: 'Main', lastFour: '1234', currency: 'INR' }]));
  t.mock.method(BankStatement, 'find', () => query([]));
  const cash = await financialReportExport(workspaceId, 'cash-flow', { from: '2026-12-01', to: '2026-12-10' });
  assert.deepEqual(cash.tables[2].rows, [['Main (ending 1234)', 'INR']]);
});
