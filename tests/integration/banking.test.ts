import Invoice from '../../src/models/Invoice';
import Payment from '../../src/models/Payment';
import { api, as, expectStatus } from '../helpers/api';
import { createMember, createOwner } from '../helpers/factories';

const root = '/api/finance/banking';
const header = 'booking_date,value_date,reference,description,debit,credit,balance';
const accountFields = { label: 'Operations', bankName: 'Example Bank', type: 'Current', currency: 'INR', lastFour: '0042' };
type Agent = ReturnType<typeof as>;

async function setup() {
  const owner = await createOwner();
  const agent = as(owner.token);
  const result = await agent.post(`${root}/accounts`).send(accountFields);
  expectStatus(result, 201);
  return { agent, owner, accountId: result.body._id };
}

const statementBody = (rows: string[], opening = '1000', closing = '1150', start = '2026-11-01', end = '2026-11-30') =>
  ({ csv: [header, ...rows].join('\r\n'), opening, closing, start, end });

async function preview(agent: Agent, accountId: string, data: ReturnType<typeof statementBody>) {
  const result = await agent.post(`${root}/accounts/${accountId}/statements/preview`).send(data);
  expectStatus(result, 200);
  return result.body;
}

async function imported(agent: Agent, accountId: string, data: ReturnType<typeof statementBody>) {
  const result = await preview(agent, accountId, data);
  expect(result.statement._id).toBeDefined();
  const id = result.statement._id;
  expectStatus(await agent.post(`${root}/statements/${id}/commit`).send({ accountVerified: true }), 200);
  const period = `${root}/periods/${id}`;
  const opened = await agent.post(`${period}/open`).send({});
  expectStatus(opened, 200);
  return { period, id, rows: result.statement.rows, version: opened.body.periodVersion };
}

async function invoice(agent: Agent) {
  const created = await agent.post('/api/clients').send({ companyName: 'Reconciliation Customer' });
  expectStatus(created, 201);
  const clientId = created.body.client._id;
  const response = await agent.post('/api/invoices').send({
    clientId, dueDate: '2030-01-01', billingAddress: '42 Main Street', items: [{ name: 'Consulting', unit: 'hour', quantity: 1, unitPrice: 1000 }],
  });
  expectStatus(response, 201);
  const invoiceId = response.body._id;
  expectStatus(await agent.post(`/api/invoices/${invoiceId}/send`), 200);
  return { invoiceId, clientId };
}

async function recordReceipt(agent: Agent, invoiceId: string, amt = 150, method = 'Bank Transfer') {
  const response = await agent.post(`/api/invoices/${invoiceId}/payment`).set('Idempotency-Key', method.replace(/ /g, '-'))
    .send({ amount: amt, paymentMethod: method, referenceNumber: 'REF-150', paymentDate: '2026-11-02' });
  expectStatus(response, 201);
  return response.body.payment._id;
}

describe('Banking and reconciliation', () => {
  it('isolates accounts and preview files across workspaces and persists only the account ending', async () => {
    const { agent, owner, accountId } = await setup();
    const admin = as((await createMember(owner, { accessLevel: 'Admin' })).token);
    const employee = as((await createMember(owner, { accessLevel: 'Executive' })).token);
    expectStatus(await admin.get(`${root}/accounts`), 200);
    expectStatus(await employee.get(`${root}/accounts`), 403);
    expectStatus(await api().get(`${root}/accounts`), 401);
    expectStatus(await agent.post(`${root}/accounts`).send({ ...accountFields, lastFour: '12345678' }), 422);
    const second = as((await createOwner()).token);
    expectStatus(await second.get(`${root}/accounts/${accountId}/statements`), 404);
    expectStatus(await second.patch(`${root}/accounts/${accountId}`).send(accountFields), 404);
    const { statement } = await preview(agent, accountId, statementBody(['2026-11-02,,REF-150,Received,,150,1150']));
    expectStatus(await second.post(`${root}/statements/${statement._id}/commit`).send({ accountVerified: true }), 404);
    expect((await agent.get(`${root}/accounts`)).body.items).toMatchObject([{ lastFour: '0042' }]);
    expectStatus(await admin.post(`${root}/statements/${statement._id}/commit`).send({ accountVerified: true }), 200);
    expectStatus(await admin.post(`${root}/periods/${statement._id}/open`).send({}), 200);
    // Finalizing is permission based (Banking → Delete), not owner-only: a member with no grants is refused.
    expectStatus(await employee.post(`${root}/periods/${statement._id}/finalize`).send({ version: 1 }), 403);
  });

  it('validates row and balance errors and commits an exact confirmed preview only once', async () => {
    const { agent, accountId } = await setup();
    const bad = await preview(agent, accountId, statementBody(['2026-11-31,,REF-150,Bad,,150,1150']));
    expect(bad).toMatchObject({ errorCount: 1, errors: [{ row: 2 }], controlError: expect.any(String) });
    expect(bad.statement).not.toHaveProperty('_id');
    const data = statementBody(['2026-11-02,2026-11-03,=1+2,"Payment,\r\nsecond line",,150,1150']);
    const result = await preview(agent, accountId, data);
    const { _id: id } = result.statement;
    expect(result.statement.rows).toMatchObject([{ sourceRow: 2, valueDate: '2026-11-03', signedMinor: 15000,
      description: 'Payment,\nsecond line' }]);
    expectStatus(await agent.post(`${root}/statements/${id}/commit`).send({}), 422);
    const writes = await Promise.all([1, 2].map(() => agent.post(`${root}/statements/${id}/commit`).send({ accountVerified: true })));
    writes.forEach(result => expectStatus(result, 200));
    expect(await preview(agent, accountId, data)).toMatchObject({ duplicate: true, statement: { _id: id, status: 'committed' } });
    const overlap = await preview(agent, accountId, statementBody(['2026-11-03,,OTHER,Received,,150,1150']));
    expect(overlap.overlapError).toMatch(/overlap/);
    const tx = await agent.get(`${root}/transactions`).query({ accountId, state: 'unmatched', direction: 'credit', search: 'payment,' });
    expectStatus(tx, 200);
    expect(tx.body).toMatchObject({ total: 1 });
    const csv = await agent.get(`${root}/transactions/export`).query({ accountId });
    expectStatus(csv, 200);
    expect(csv.text).toContain('"\'=1+2"');
  });

  it('accepts a mapped semicolon CSV with day-first dates, signed amount, and comma decimals', async () => {
    const { agent, accountId } = await setup();
    const result = await agent.post(`${root}/accounts/${accountId}/statements/preview`).send({
      csv: '\uFEFFDate;Amount;Narration;iso;account\n02/11/2026;-5,25;Monthly fee;INR;0042',
      start: '2026-11-01', end: '2026-11-30', opening: '10,50', closing: '5,25',
      delimiter: ';', dateFormat: 'DMY', amountMode: 'signed', decimal: ',',
      mapping: { booking_date: 'Date', description: 'Narration', currency: 'iso', last_four: 'account' },
    });
    expectStatus(result, 200);
    expect(result.body.statement).toMatchObject({ _id: expect.any(String), closingMinor: 525,
      rows: [{ bookingDate: '2026-11-02', signedMinor: -525, description: 'Monthly fee' }] });
  });

  it('matches a posted receipt once without changing its invoice and requires a bank reversal before CRM void', async () => {
    const { agent, accountId } = await setup();
    const { invoiceId } = await invoice(agent);
    const sourceId = await recordReceipt(agent, invoiceId);
    const { period, id, rows, version } = await imported(agent, accountId, statementBody([
      '2026-11-02,,REF-150,Received,,150,1150', '2026-11-02,,REF-150,Received,,150,1300',
    ], '1000', '1300'));
    const suggestion = await agent.get(`${period}/rows/${rows[0]._id}/suggestions`);
    expectStatus(suggestion, 200);
    expect(suggestion.body.items).toMatchObject([{ sourceId, invoiceId, referenceMatches: true }]);
    const close = async (data: object = {}) => {
      const { decisionDigest } = (await agent.get(period)).body;
      return agent.post(`${period}/finalize`).send({ version, decisionDigest, ...data });
    };
    expectStatus(await close(), 409);
    const submissions = await Promise.all(rows.map((row: { _id: string }) =>
      agent.post(`${period}/rows/${row._id}/decision`).send({ kind: 'match', sourceId, invoiceId })));
    expect(submissions.map(value => value.status).sort()).toEqual([200, 409]);
    const match = submissions.find(value => value.status === 200)!.body;
    const free = rows.find((row: { _id: string }) => row._id !== match.rowId);
    const statement = await agent.get(period);
    expectStatus(statement, 200);
    expect(statement.body).toMatchObject({ matched: 1, unresolved: 1, differenceMinor: 0 });
    expect((await Invoice.findById(invoiceId))?.amountPaid).toBe(150);
    const voidReceipt = () => agent.post(`/api/invoices/${invoiceId}/payments/${sourceId}/void`).send({ reason: 'Duplicate receipt' });
    expectStatus(await voidReceipt(), 409);
    expectStatus(await agent.post(`${period}/rows/${free._id}/decision`).send({ kind: 'exception', category: 'Other', reason: 'Awaiting evidence' }), 200);
    expectStatus(await close({ decisionDigest: statement.body.decisionDigest }), 409);
    expectStatus(await close(), 422);
    expectStatus(await close({ acceptExceptions: true, reason: 'Owner reviewed exception evidence' }), 200);
    const reverse = () => agent.post(`${period}/decisions/${match._id}/reverse`).send({ reason: 'Reviewed bank correction' });
    expectStatus(await reverse(), 409);
    const accounts = await agent.get(`${root}/accounts`);
    expectStatus(accounts, 200);
    expect(accounts.body.items).toMatchObject([{ latestFinalized: { id, balanceMinor: 130000, end: '2026-11-30' } }]);
    const report = await agent.get(`${period}/report`);
    expectStatus(report, 200);
    expect(report.headers['content-disposition']).toMatch(/bank-reconciliation/);
    expect(report.body.periodAudit[1]).toMatchObject({ action: 'finalized', digest: expect.any(String), exceptions: 1 });
    expectStatus(await agent.post(`${period}/reopen`).send({ version: version + 1, reason: 'Correct decision' }), 200);
    expectStatus(await reverse(), 200);
    expectStatus(await voidReceipt(), 200);
    expect((await agent.get(`${period}/rows/${rows[0]._id}/suggestions`)).body.items).toHaveLength(0);
  });

  it('checks statement account digits and detects a re-export of the same transactions', async () => {
    const { agent, accountId } = await setup();
    const data = { ...statementBody(['2026-11-02,,REF-150,Received,,150,1150']), autoDetect: true };
    const result = await preview(agent, accountId, data);
    expect(result.statement.accountFieldsVerified).toBe(false);
    const commit = `${root}/statements/${result.statement._id}/commit`;
    expectStatus(await agent.post(commit).send({ accountVerified: true, statementLastFour: '0097' }), 422);
    expectStatus(await agent.post(commit).send({ accountVerified: true, statementLastFour: '0042' }), 200);
    const duplicate = await preview(agent, accountId, { ...data,
      csv: 'Transaction Date,Reference Number,Narration,Withdrawal,Deposit,Running Balance\n2026-11-02,REF-150,Received,,150.00,1150.00',
    });
    expect(duplicate).toMatchObject({ duplicate: true, statement: { _id: result.statement._id } });
  });

  it('groups receipts without creating payments or allowing reuse', async () => {
    const { agent, accountId } = await setup();
    const { invoiceId } = await invoice(agent);
    const first = await recordReceipt(agent, invoiceId, 120, 'Bank Transfer');
    const second = await recordReceipt(agent, invoiceId, 30, 'UPI');
    const { period, rows } = await imported(agent, accountId, statementBody([
      '2026-11-02,,REF-150,Combined transfer,,150,1150',
      '2026-11-02,,REF-150,Second transfer,,120,1270',
    ], '1000', '1270'));
    const rowPath = `${period}/rows/${rows[0]._id}`;
    const suggestions = await agent.get(`${rowPath}/suggestions?combine=true`);
    expectStatus(suggestions, 200);
    expect(suggestions.body.items.map((item: { sourceId: string }) => item.sourceId)).toEqual(expect.arrayContaining([first, second]));
    const result = await agent.post(`${rowPath}/decision`).send({
      kind: 'match', reason: 'Reviewed combined deposit',
      movements: [{ invoiceId, sourceId: first }, { invoiceId, sourceId: second }],
    });
    expectStatus(result, 200);
    expect(result.body.allocations).toHaveLength(2);
    expect((await Invoice.findById(invoiceId))?.amountPaid).toBe(150);
    const repeat = await agent.post(`${period}/rows/${rows[1]._id}/decision`)
      .send({ kind: 'match', invoiceId, sourceId: first });
    expectStatus(repeat, 409);
    expectStatus(await agent.post(`/api/invoices/${invoiceId}/payments/${first}/void`)
      .send({ reason: 'Test protection' }), 409);
  });

  it('includes recorded legacy UPI and confirmed refunds while excluding cash, pending refunds, and voided receipts', async () => {
    const { agent, accountId } = await setup();
    const { invoiceId, clientId } = await invoice(agent);
    const bankReceipt = await recordReceipt(agent, invoiceId, 300);
    await recordReceipt(agent, invoiceId, 150, 'Cash');
    const document = (await Invoice.findById(invoiceId))!;
    const legacy = await Payment.create({
      workspaceId: document.workspaceId, invoiceId, clientId, amount: 150, currency: 'INR',
      paymentDate: new Date('2026-11-02'), paymentMethod: 'UPI', referenceNumber: 'LEGACY',
      createdBy: document.createdBy, createdByModel: document.createdByModel,
    });
    const refund = await agent.post(`/api/finance/invoices/${invoiceId}/payments/${bankReceipt}/refunds`)
      .set('Idempotency-Key', 'new-refund').send({ amount: 50, reason: 'Confirmed by customer' });
    expectStatus(refund, 201);
    const { rows, period } = await imported(agent, accountId, statementBody([
      '2026-11-02,,LEGACY,Legacy,,150,1150', '2026-11-03,,RF-50,Refund,50,,1100',
    ], '1000', '1100'));
    const candidates = async (index: number) => {
      const result = await agent.get(`${period}/rows/${rows[index]._id}/suggestions`);
      expectStatus(result, 200);
      return result.body.items;
    };
    expect(await candidates(0)).toMatchObject([{ sourceId: String(legacy._id), referenceMatches: true }]);
    expect(await candidates(1)).toHaveLength(0);
    expectStatus(await agent.post(`/api/invoices/${invoiceId}/payments/${legacy._id}/void`).send({ reason: 'Legacy correction' }), 200);
    expect(await candidates(0)).toHaveLength(0);
    const confirmed = await agent.post(`/api/finance/invoices/${invoiceId}/refunds/${refund.body.entry._id}/confirm`)
      .set('Idempotency-Key', 'confirm-refund').send({ referenceNumber: 'RF-50', refundDate: '2026-11-03' });
    expectStatus(confirmed, 200);
    const [candidate] = await candidates(1);
    expect(candidate).toMatchObject({ kind: 'refund', amountMinor: 5000, referenceMatches: true });
    expectStatus(await agent.post(`${period}/rows/${rows[1]._id}/decision`).send({
      kind: 'match', invoiceId, sourceId: candidate.sourceId,
    }), 200);
    expect((await Invoice.findById(invoiceId))?.amountPaid).toBe(400);
  });

  it('blocks closing across missing coverage and reopening a period with a downstream close', async () => {
    const { agent, accountId } = await setup();
    const first = await imported(agent, accountId, statementBody([], '1000', '1000', '2026-09-01', '2026-09-30'));
    const next = await imported(agent, accountId, statementBody(['2026-11-01,,FEE,Fee,1,,999'], '1000', '999', '2026-11-01', '2026-11-30'));
    const close = async (period: string, version: number) => {
      const { decisionDigest } = (await agent.get(period)).body;
      return agent.post(`${period}/finalize`).send({ version, decisionDigest, acceptExceptions: true, reason: 'Reviewed small fee' });
    };
    expectStatus(await close(first.period, first.version), 200);
    expectStatus(await agent.post(`${next.period}/rows/${next.rows[0]._id}/decision`)
      .send({ kind: 'exception', category: 'Bank fee', reason: 'Statement fee' }), 200);
    expectStatus(await close(next.period, next.version), 409);
    const bridge = await imported(agent, accountId, statementBody(['2026-10-02,,INTEREST,Interest,,1,1001', '2026-10-03,,FEE,Fee,1,,1000'],
      '1000', '1000', '2026-10-01', '2026-10-31'));
    for (const row of bridge.rows) {
      expectStatus(await agent.post(`${bridge.period}/rows/${row._id}/decision`)
        .send({ kind: 'exception', category: 'Other', reason: 'Reviewed bank movement' }), 200);
    }
    expectStatus(await close(bridge.period, bridge.version), 200);
    expectStatus(await close(next.period, next.version), 200);
    expectStatus(await agent.post(`${first.period}/reopen`).send({ version: 2, reason: 'Review' }), 409);
    expectStatus(await agent.post(`${root}/accounts/${accountId}/archive`).send({ archived: true }), 200);
    expectStatus(await agent.get(next.period), 200);
  });
});
