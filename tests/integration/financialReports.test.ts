import { Types } from 'mongoose';
import Expense from '../../src/models/Expense';
import { financeToday } from '../../src/services/finance/dates';
import { api, as, expectStatus } from '../helpers/api';
import { createOwner } from '../helpers/factories';

const base = '/api/finance/reports';

it('reports issued sales, dated reversals, collections and current open receivables', async () => {
  const owner = await createOwner();
  const agent = as(owner.token);
  const today = await financeToday(owner.user._id);
  const client = await agent.post('/api/clients').send({ companyName: '=Customer', contactEmail: 'buyer@example.test' });
  expectStatus(client, 201);
  const create = () => agent.post('/api/invoices').send({
    clientId: client.body.client._id, dueDate: today, billingAddress: 'Main Street', currency: 'INR',
    items: [{ name: 'Consulting', unit: 'hour', quantity: 1, unitPrice: 100, taxRatePercent: 18 }],
  });

  const invoice = await create();
  const reversed = await create();
  const draft = await create();
  for (const result of [invoice, reversed, draft]) expectStatus(result, 201);
  for (const result of [invoice, reversed]) expectStatus(await agent.post(`/api/invoices/${result.body._id}/send`), 200);
  expectStatus(await agent.post(`/api/invoices/${reversed.body._id}/void`), 200);
  expectStatus(await agent.post(`/api/invoices/${invoice.body._id}/payment`).set('Idempotency-Key', 'report-test')
    .send({ amount: 25, paymentMethod: 'Bank Transfer', paymentDate: today }), 201);

  const sales = await agent.get(base + '/sales').query({ from: today, to: today, limit: 1 });
  expectStatus(sales, 200);
  expect(sales.body.total).toBe(3);
  expect(sales.body.items).toHaveLength(1);
  expect(sales.body.totals).toMatchObject([{ _id: 'INR', amountMinor: 11800, taxMinor: 1800 }]);
  const receipts = await agent.get(base + '/collections').query({ from: today, to: today });
  expectStatus(receipts, 200);
  expect(receipts.body.totals).toMatchObject([{ _id: 'INR', amountMinor: 2500, receiptsMinor: 2500 }]);
  const ar = await agent.get(base + '/receivables');
  expectStatus(ar, 200);
  expect(ar.body.items).toMatchObject([{ sourceId: invoice.body._id, amountMinor: 9300, bucket: 'Current' }]);
  const csv = await agent.get(base + '/sales/export').query({ from: today, to: today });
  expectStatus(csv, 200);
  expect(csv.text).toContain("'=Customer");
  const outsider = await createOwner();
  const other = await as(outsider.token).get(base + '/sales');
  expectStatus(other, 200);
  expect(other.body.items).toEqual([]);
  expectStatus(await api().get(base + '/sales/export'), 401);
});

it('keeps expenses and profit and loss separate by currency', async () => {
  const owner = await createOwner();
  const agent = as(owner.token);
  const today = await financeToday(owner.user._id);
  await Expense.collection.insertMany(['INR', 'USD', 'JPY'].map((currency, index) => ({
    workspaceId: owner.user._id, expenseNumber: 'EXP-' + index, status: 'APPROVED',
    expenseDate: new Date(today), isDeleted: false, currency, totalAmount: 12, taxAmount: 2,
    categoryId: new Types.ObjectId(),
  })));
  const report = await agent.get(base + '/expenses').query({ from: today, to: today });
  expectStatus(report, 200);
  expect(report.body.totals).toMatchObject([
    { _id: 'INR', amountMinor: 1200 }, { _id: 'JPY', amountMinor: 12 }, { _id: 'USD', amountMinor: 1200 },
  ]);
  const usd = await agent.get(base + '/expenses').query({ currency: 'USD' });
  expectStatus(usd, 200);
  expect(usd.body.items).toHaveLength(1);
  const summary = await agent.get(base + '/summary');
  expectStatus(summary, 200);
  expect(summary.body.figures.find((figure: { dataset: string }) => figure.dataset === 'expenses').totals)
    .toEqual(report.body.totals);
  const ap = await agent.get(base + '/accounts-payable');
  expectStatus(ap, 200);
  expect(ap.body.available).toBe(true);
  expect(ap.body.items).toEqual([]);
  expectStatus(await agent.get(base + '/accounts-payable/export'), 200);
  const profit = await agent.get(base + '/profit-and-loss').query({ from: today, to: today, currency: 'INR' });
  expectStatus(profit, 200);
  expect(profit.body.totals).toMatchObject([{ _id: 'INR', revenueMinor: 0, expenseMinor: 1200, amountMinor: -1200 }]);
  expectStatus(await agent.get(base + '/sales').query({ from: '2026-02-30' }), 422);
});
