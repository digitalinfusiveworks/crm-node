import Invoice from '../../src/models/Invoice';
import Payment from '../../src/models/Payment';
import EmailOutbox from '../../src/models/EmailOutbox';
import { processEmailOutboxBatch } from '../../src/jobs/emailOutboxWorker';
import { financeToday } from '../../src/services/finance/dates';
import { api, as, expectStatus } from '../helpers/api';
import { createOwner } from '../helpers/factories';

async function fixture(amount = 1000, dueDate = '2030-01-01') {
  const owner = await createOwner();
  const agent = as(owner.token);
  const client = await agent.post('/api/clients').send({ companyName: 'Acme', contactEmail: 'guest@example.test' });
  expectStatus(client, 201);
  const draft = await agent.post('/api/invoices').send({
    clientId: client.body.client._id, dueDate, billingAddress: 'Main Street',
    items: [{ name: 'Consulting', unit: 'hour', quantity: 1, unitPrice: amount }],
  });
  expectStatus(draft, 201);
  return { agent, draft: draft.body, client: client.body.client, id: draft.body._id };
}

const payment = (agent: ReturnType<typeof as>, id: string, amount: number, key: string) =>
  agent.post(`/api/invoices/${id}/payment`).set('Idempotency-Key', key)
    .send({ amount, paymentMethod: 'Bank Transfer', referenceNumber: 'TEST-REF', paymentDate: '2025-01-01' });

describe('Customer finance collections', () => {
  it('serializes competing receipts and replays a successful submission with one ledger row', async () => {
    const { agent, id, draft, client } = await fixture();
    expectStatus(await api().get(`/api/public/invoices/${draft.publicToken}`), 404);
    expectStatus(await agent.post(`/api/invoices/${id}/send`), 200);
    const concurrent = await Promise.all([payment(agent, id, 600, 'first'), payment(agent, id, 600, 'second')]);
    expect(concurrent.map(row => row.status).sort()).toEqual([201, 400]);
    const acceptedIndex = concurrent.findIndex(row => row.status === 201);
    const accepted = concurrent[acceptedIndex];
    const key = acceptedIndex === 0 ? 'first' : 'second';
    const replay = await payment(agent, id, 600, key);
    expectStatus(replay, 200);
    expect(replay.body.payment._id).toEqual(accepted.body.payment._id);
    expectStatus(await payment(agent, id, 1, key), 409);

    const rows = await agent.get('/api/finance/transactions').query({ search: 'Acme', method: 'Bank Transfer' });
    expectStatus(rows, 200);
    expect(rows.body.items).toMatchObject([{ invoiceId: id, kind: 'receipt', amountMinor: 60000 }]);
    expect(rows.body.totals).toMatchObject([{ _id: 'INR', net: 60000 }]);
    const outstanding = await agent.get('/api/finance/outstanding').query({ clientId: client._id });
    expectStatus(outstanding, 200);
    expect(outstanding.body.items).toMatchObject([{ _id: id, amountDue: 400, settlement: 'Partially paid' }]);
    // Outstanding also says what is left PER CUSTOMER (billed 1000, paid 600, left 400)…
    expect(outstanding.body.byClient).toMatchObject([{
      _id: { currency: 'INR', clientId: client._id }, invoices: 1, invoicedMinor: 100000, paidMinor: 60000, outstandingMinor: 40000,
    }]);
    // …while Payment Collections says what was COLLECTED per customer, agreeing with All Transactions.
    const collections = await agent.get('/api/finance/collections').query({ clientId: client._id });
    expectStatus(collections, 200);
    expect(collections.body.items).toMatchObject([{ currency: 'INR', invoices: 1, payments: 1, receipt: 60000, void: 0, refund: 0, net: 60000 }]);
    expect(collections.body.totals).toMatchObject([{ _id: 'INR', receipt: 60000, net: 60000 }]);
    const pub = await api().get(`/api/public/invoices/${draft.publicToken}`);
    expectStatus(pub, 200);
    expect(pub.body).not.toHaveProperty('auditTrail');
    expect(pub.body).not.toHaveProperty('publicToken');
    expect(pub.body).not.toHaveProperty('financeEntries');
    const stranger = await createOwner();
    const other = await as(stranger.token).get('/api/finance/transactions');
    expectStatus(other, 200);
    expect(other.body.items).toHaveLength(0);
  });

  it('keeps the original legacy receipt and adds a single signed void correction', async () => {
    const { agent, id, client } = await fixture();
    expectStatus(await agent.post(`/api/invoices/${id}/send`), 200);
    const invoice = (await Invoice.findById(id))!;
    const old = await Payment.create({
      workspaceId: invoice.workspaceId, invoiceId: id, clientId: client._id, amount: 250, currency: 'INR',
      paymentDate: new Date('2025-01-01'), paymentMethod: 'UPI', referenceNumber: '=1+1',
      createdBy: invoice.createdBy, createdByModel: invoice.createdByModel,
    });
    const receipt = await agent.get(`/api/finance/invoices/${id}/payments/${old._id}/receipt`);
    expectStatus(receipt, 200);
    expect(receipt.headers['content-type']).toMatch(/application\/pdf/);
    const correction = await agent.post(`/api/invoices/${id}/payments/${old._id}/void`).send({ reason: 'Duplicate legacy receipt' });
    expectStatus(correction, 200);
    expect(correction.body.invoice).toMatchObject({ amountPaid: 0, amountDue: 1000 });
    expect((await Payment.findById(old._id))?.status).toBe('Recorded');
    const rows = await agent.get('/api/finance/transactions');
    expectStatus(rows, 200);
    expect(rows.body.totals).toMatchObject([{ receipt: 25000, void: 25000, net: 0 }]);
    const csv = await agent.get('/api/finance/transactions/export');
    expectStatus(csv, 200);
    expect(csv.text).toContain('"\'=1+1"');
  });

  it('reserves refundable amounts and posts the offline refund once with its bank evidence', async () => {
    const { agent, id } = await fixture();
    expectStatus(await agent.post(`/api/invoices/${id}/send`), 200);
    const receipt = await payment(agent, id, 800, 'original');
    expectStatus(receipt, 201);
    const route = `/api/finance/invoices/${id}/payments/${receipt.body.payment._id}/refunds`;
    const requests = await Promise.all(['first-refund', 'second-refund'].map(key =>
      agent.post(route).set('Idempotency-Key', key).send({ amount: 500, reason: 'Verified overbilling refund' })));
    expect(requests.map(row => row.status).sort()).toEqual([201, 409]);
    const list = await agent.get('/api/finance/refunds');
    expectStatus(list, 200);
    expect(list.body.items).toMatchObject([{ amountMinor: 50000, status: 'Requested' }]);
    const refundId = requests.find(row => row.status === 201)!.body.entry._id;
    const confirm = () => agent.post(`/api/finance/invoices/${id}/refunds/${refundId}/confirm`)
      .set('Idempotency-Key', 'bank-confirmed').send({ referenceNumber: 'BANK-REFUND', refundDate: '2025-01-02' });
    const success = await confirm();
    expectStatus(success, 200);
    expect(success.body.invoice).toMatchObject({ amountPaid: 300, amountDue: 700 });
    expectStatus(await confirm(), 200);
    const tx = await agent.get('/api/finance/transactions');
    expectStatus(tx, 200);
    expect(tx.body.totals).toMatchObject([{ receipt: 80000, refund: 50000, net: 30000 }]);
  });

  it('queues only one reminder per request and cancels it when the invoice is settled before delivery', async () => {
    const { agent, id } = await fixture(1000);
    const previousUrl = process.env.PUBLIC_APP_URL;
    process.env.PUBLIC_APP_URL = 'https://app.example.test';
    try {
      expectStatus(await agent.post(`/api/invoices/${id}/send`), 200);
      const queue = () => agent.post(`/api/finance/invoices/${id}/reminders`)
        .set('Idempotency-Key', 'same-reminder').send({});
      const reminder = await queue();
      expectStatus(reminder, 202);
      expect((await queue()).body._id).toBe(reminder.body._id);
      expect(await EmailOutbox.countDocuments({ emailType: 'finance.payment_reminder' })).toBe(1);
      expectStatus(await payment(agent, id, 1000, 'full-payment'), 201);
      await processEmailOutboxBatch();
      const list = await agent.get('/api/finance/reminders');
      expectStatus(list, 200);
      expect(list.body.items).toMatchObject([{ status: 'cancelled' }]);
    } finally {
      if (previousUrl === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = previousUrl;
    }
  });

  it('reports an invoice due today separately from overdue', async () => {
    const preliminary = await fixture();
    const scope = (await Invoice.findById(preliminary.id))!.workspaceId;
    const day = await financeToday(scope);
    await Invoice.updateOne({ _id: preliminary.id }, { $set: { dueDate: new Date(day) } });
    expectStatus(await preliminary.agent.post(`/api/invoices/${preliminary.id}/send`), 200);
    const today = await preliminary.agent.get('/api/finance/outstanding').query({ aging: 'today' });
    expectStatus(today, 200);
    expect(today.body.items).toMatchObject([{ _id: preliminary.id, daysPastDue: 0 }]);
    expect(today.body.aging).toMatchObject([{ _id: { currency: 'INR', bucket: 'today' }, count: 1, amountMinor: 100000 }]);
    expect((await preliminary.agent.get('/api/finance/outstanding').query({ aging: 'overdue' })).body.total).toBe(0);
  });
});

it('rejects the same reference submitted under different keys and preserves the cached invoice balance', async () => {
  const { agent, id } = await fixture();
  expectStatus(await agent.post(`/api/invoices/${id}/send`), 200);
  const receipts = await Promise.all([payment(agent, id, 200, 'first-submit'), payment(agent, id, 200, 'after-reopen')]);
  expect(receipts.map(row => row.status).sort()).toEqual([201, 409]);
  expect(receipts.find(row => row.status === 409)?.body.code).toBe('DUPLICATE_PAYMENT_REFERENCE');
  const detail = await agent.get(`/api/invoices/${id}`);
  expectStatus(detail, 200);
  expect(detail.body).toMatchObject({ amountPaid: 200, amountDue: 800, payments: [{ amount: 200 }] });
});

it('rejects an edit that tries to save after the original invoice was published and paid', async () => {
  const { agent, id } = await fixture();
  let enterSave!: () => void;
  let resumeSave!: () => void;
  const saveStarted = new Promise<void>(resolve => { enterSave = resolve; });
  const resume = new Promise<void>(resolve => { resumeSave = resolve; });
  const validate = Invoice.prototype.validate;
  const spy = jest.spyOn(Invoice.prototype, 'validate').mockImplementation(async function(this: any, ...args: any[]) {
    if (String(this._id) === id && this.isModified('currency') && this.currency === 'USD') {
      enterSave();
      await resume;
    }
    return (validate as any).apply(this, args);
  });
  const edit = agent.put(`/api/invoices/${id}`).send({ currency: 'USD' }).then(response => response);
  try {
    await Promise.race([saveStarted, edit.then(() => { throw new Error('Draft edit did not reach validation.'); })]);
    expectStatus(await agent.post(`/api/invoices/${id}/send`), 200);
    expectStatus(await payment(agent, id, 200, 'receipt-during-edit'), 201);
    resumeSave();
    expectStatus(await edit, 409);
    const detail = await agent.get(`/api/invoices/${id}`);
    expect(detail.body).toMatchObject({ currency: 'INR', amountPaid: 200, payments: [{ currency: 'INR', amount: 200 }] });
  } finally {
    resumeSave();
    await edit.catch(() => undefined);
    spy.mockRestore();
  }
});

it('allows a same-calendar-day refund for a timestamped legacy receipt and hides further refund eligibility when exhausted', async () => {
  const { agent, id, client } = await fixture();
  expectStatus(await agent.post(`/api/invoices/${id}/send`), 200);
  const invoice = (await Invoice.findById(id))!;
  const original = await Payment.create({
    workspaceId: invoice.workspaceId, invoiceId: id, clientId: client._id, amount: 250, currency: 'INR',
    paymentDate: new Date('2025-01-01T10:00:00Z'), paymentMethod: 'UPI',
    createdBy: invoice.createdBy, createdByModel: invoice.createdByModel,
  });
  const request = await agent.post(`/api/finance/invoices/${id}/payments/${original._id}/refunds`)
    .send({ amount: 250, reason: 'Same day refund' });
  expectStatus(request, 201);
  const refund = await agent.post(`/api/finance/invoices/${id}/refunds/${request.body.entry._id}/confirm`)
    .send({ refundDate: '2025-01-01', referenceNumber: 'REFUND-001' });
  expectStatus(refund, 200);
  expect(refund.body.invoice).toMatchObject({ amountPaid: 0, amountDue: 1000 });
  const transactions = await agent.get('/api/finance/transactions').query({ type: 'receipt' });
  expectStatus(transactions, 200);
  expect(transactions.body.items).toMatchObject([{ paymentId: String(original._id), refundableMinor: 0 }]);
});

it('requires a whole JPY invoice total and declines receipts against fractional legacy totals', async () => {
  const { agent, id, client } = await fixture();
  const response = await agent.post('/api/invoices').send({
    clientId: client._id, currency: 'JPY', dueDate: '2030-01-01', billingAddress: 'Main Street',
    items: [{ name: 'Consulting', unit: 'hour', quantity: 1, unitPrice: 100.5 }],
  });
  expectStatus(response, 422);
  expect(response.body.message).toMatch(/whole JPY amount/);
  await Invoice.updateOne({ _id: id }, { $set: { status: 'Sent', currency: 'JPY', grandTotal: 100.5, amountDue: 100.5 } });
  expectStatus(await payment(agent, id, 101, 'legacy-fractional'), 422);
  expect((await Invoice.findById(id))?.amountDue).toBe(100.5);
});

it('queues the published invoice once, deduplicates competing reminders, and labels simulation accurately', async () => {
  const { agent, id } = await fixture();
  const previousUrl = process.env.PUBLIC_APP_URL;
  process.env.PUBLIC_APP_URL = 'https://app.example.test';
  try {
    const publish = () => agent.post(`/api/invoices/${id}/send`);
    expectStatus(await publish(), 200);
    expectStatus(await publish(), 200);
    expect(await EmailOutbox.countDocuments({ entityId: id, emailType: 'finance.invoice_issued' })).toBe(1);
    const reminderResponses = await Promise.all(['one', 'two'].map(key =>
      agent.post(`/api/finance/invoices/${id}/reminders`).set('Idempotency-Key', key).send({})));
    reminderResponses.forEach(response => expectStatus(response, 202));
    expect(reminderResponses[0].body._id).toBe(reminderResponses[1].body._id);
    expect(await EmailOutbox.countDocuments({ entityId: id, emailType: 'finance.payment_reminder' })).toBe(1);
    await processEmailOutboxBatch();
    expect(await EmailOutbox.countDocuments({ entityId: id, status: 'sent', provider: 'test' })).toBe(2);
    await EmailOutbox.updateOne({ _id: reminderResponses[0].body._id }, { $set: { provider: 'log' } });
    const logged = await agent.get('/api/finance/reminders');
    expectStatus(logged, 200);
    expect(logged.body.items).toMatchObject([{ status: 'logged' }]);
  } finally {
    if (previousUrl === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = previousUrl;
  }
});
