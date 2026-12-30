import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultFinanceConfiguration, FinanceConfiguration, validateFinanceConfiguration } from '../src/services/finance/configuration';
import { FinanceError } from '../src/services/finance/ledger';
import { TaxEngineSettings } from '../src/models/TaxEngine';
import { previewInvoiceTax } from '../src/services/finance/tax/store';

test('validates currency and payment terms independently from tax setup', () => {
  assert.deepEqual(validateFinanceConfiguration({
    ...defaultFinanceConfiguration, defaultCurrency: 'jpy', invoiceTerms: ' Net 30 ',
  }), { defaultCurrency: 'JPY', invoiceTerms: 'Net 30' });
  assert.throws(() => validateFinanceConfiguration({ ...defaultFinanceConfiguration, defaultCurrency: 'AMD' }), /supported currency/);
  assert.throws(() => validateFinanceConfiguration({ ...defaultFinanceConfiguration, revision: -1 }), /revision/);
});

test('rejects retired tax settings on the finance settings API', () => {
  for (const values of [{ taxEnabled: true }, { registration: 'pilot' }, { rules: [] }]) {
    assert.throws(() => validateFinanceConfiguration({ ...defaultFinanceConfiguration, ...values }), /Manage tax rules/);
  }
});

test('blocks previews and issue for workspaces that still depend on the retired calculator', async t => {
  const workspaceId = '65f0a0a0a0a0a0a0a0a0a0a0';
  t.mock.method(TaxEngineSettings, 'findOne', () => ({ select: () => ({ lean: async () => null }) }));
  t.mock.method(FinanceConfiguration, 'exists', (filter: unknown) => {
    assert.deepEqual(filter, { workspaceId, taxEnabled: true });
    return Promise.resolve({ _id: workspaceId });
  });
  await assert.rejects(previewInvoiceTax(workspaceId, {}), error =>
    error instanceof FinanceError && error.code === 'TAX_ENGINE_SETUP_REQUIRED');
});

test('uses existing invoice tax fields when managed tax is off and there is no prior managed configuration', async t => {
  t.mock.method(TaxEngineSettings, 'findOne', () => ({ select: () => ({ lean: async () => null }) }));
  t.mock.method(FinanceConfiguration, 'exists', async () => null);
  assert.equal(await previewInvoiceTax('65f0a0a0a0a0a0a0a0a0a0a0', {}), null);
});
