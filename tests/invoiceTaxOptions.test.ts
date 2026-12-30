import assert from 'node:assert/strict';
import test from 'node:test';
import Client from '../src/models/Client';
import User from '../src/models/User';
import { TaxEngineSettings, TaxExemption, TaxRegistration, TaxRuleModel } from '../src/models/TaxEngine';
import { invoiceTaxOptions, previewInvoiceTax } from '../src/services/finance/tax/store';

test('invoice options and send previews share the same scoped tax calculation', async t => {
  const workspaceId = '65f0a0a0a0a0a0a0a0a0a0a0';
  const read = (value: unknown) => ({ select: () => ({ lean: async () => value }) });
  t.mock.method(TaxEngineSettings, 'findOne', () => read({ enabled: true, revision: 1 }));
  t.mock.method(User, 'findById', () => read({ business: { country: 'ID' } }));
  t.mock.method(Client, 'findOne', () => read({}));
  t.mock.method(TaxRegistration, 'find', () => ({ lean: async () => [
    { _id: 'reg', country: 'ID', validFrom: '2026-12-01' },
  ] }));
  t.mock.method(TaxExemption, 'find', () => ({ lean: async () => [] }));
  const rule = (taxType: string, ratePercent: number, country = 'ID') => ({
    _id: taxType, taxType, country, registrationId: 'reg', treatment: 'standard',
    effectiveFrom: '2026-12-01', priority: 0, components: [{ code: taxType, ratePercent, base: 'taxable' }],
  });
  t.mock.method(TaxRuleModel, 'find', (query: unknown) => {
    assert.deepEqual(query, { workspaceId, status: 'published' });
    return { lean: async () => [
      rule('CUSTOM', 6), rule('OTHER', 10), rule('ABROAD', 12, 'IN'),
      { ...rule('CM_TEST', 10), treatment: 'reverse_charge', requireBuyerTaxId: true, invoiceWording: 'Recipient accounts for tax.' },
    ] };
  });

  const invoice = {
    _id: 'invoice', invoiceDate: '2026-12-16', currency: 'INR', clientId: 'client',
    billingCountry: 'Indonesia', items: [{ quantity: 1, unitPrice: 1000 }],
  };
  const missing = await invoiceTaxOptions(workspaceId, { ...invoice, billingCountry: '' });
  assert.equal(missing.problem?.code, 'TAX_COUNTRY_REQUIRED');
  const options = await invoiceTaxOptions(workspaceId, invoice);
  assert.deepEqual(options.options, [
    { taxType: 'CM_TEST', totalTax: null, requiresBuyerTaxId: true },
    { taxType: 'CUSTOM', totalTax: 60 },
    { taxType: 'OTHER', totalTax: 100 },
  ]);
  const reverse = { ...invoice, taxContext: { taxType: 'CM_TEST' } };
  const incomplete = await invoiceTaxOptions(workspaceId, reverse);
  assert.equal(incomplete.problem?.code, 'TAX_BUYER_ID_REQUIRED');
  const ready = await invoiceTaxOptions(workspaceId, { ...reverse, gstin: 'BUYER-TEST' });
  assert.deepEqual(ready.options.find(item => item.taxType === 'CM_TEST'), { taxType: 'CM_TEST', totalTax: 0, recipientTax: 100 });
  assert.equal(ready.totals?.grandTotal, 1000);
  assert.equal(options.problem?.code, 'TAX_RULE_UNRESOLVED');

  const selected = { ...invoice, taxContext: { taxType: 'CUSTOM' } };
  const draft = await invoiceTaxOptions(workspaceId, selected);
  const preview = await previewInvoiceTax(workspaceId, selected);
  assert.equal(draft.totals?.totalTax, 60);
  assert.equal(preview?.totals.grandTotal, 1060);
  assert.equal(preview?.items[0].taxAmount, 60);
  await assert.rejects(previewInvoiceTax(workspaceId, { ...invoice, taxContext: { taxType: 'ABROAD' } }), { code: 'TAX_RULE_UNRESOLVED' });
  await assert.rejects(previewInvoiceTax(workspaceId, { ...invoice, taxContext: { taxType: 'UNKNOWN' } }), { code: 'TAX_TYPE_UNAVAILABLE' });
});

test('new invoices can be created without billing country or tax even when the engine is on', async t => {
  const { default: express } = await import('express');
  const { default: request } = await import('supertest');
  const { createInvoice } = await import('../src/controllers/invoices');
  const { FinanceConfiguration } = await import('../src/services/finance/configuration');
  const { default: Invoice } = await import('../src/models/Invoice');
  const workspaceId = '65f0a0a0a0a0a0a0a0a0a0a0';
  const clientId = '65f0a0a0a0a0a0a0a0a0a0a1';
  const app = express();
  app.use(express.json());
  app.post('/', (req, res) => {
    Object.assign(req, { workspaceId, userId: workspaceId });
    void createInvoice(req, res);
  });
  const query = (row: unknown) => ({ select: () => ({ lean: async () => row }) });
  t.mock.method(Client, 'findOne', async () => ({ _id: clientId }));
  t.mock.method(FinanceConfiguration, 'findOne', () => query(null));
  t.mock.method(TaxEngineSettings, 'findOne', () => query({ enabled: true }));
  t.mock.method(Invoice, 'countDocuments', async () => 0);
  t.mock.method(Invoice, 'exists', async () => null);
  t.mock.method(Invoice, 'create', async (values: unknown) => values);

  const input = {
    clientId, invoiceDate: '2026-12-16', dueDate: '2026-12-31', billingAddress: 'Test address',
    items: [{ name: 'Service', unit: 'Item', quantity: 1, unitPrice: 1000, taxRatePercent: 6 }],
  };
  const saved = await request(app).post('/').send(input).expect(201);
  assert.equal(saved.body.taxContext.taxMode, 'none');
  assert.equal(saved.body.items[0].taxRatePercent, 0);
  assert.equal(saved.body.totalTax, 0);
  assert.equal(saved.body.amountDue, 1000);
  assert.equal(await previewInvoiceTax(workspaceId, saved.body), null);
});
