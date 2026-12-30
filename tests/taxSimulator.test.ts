import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import supertest from 'supertest';
import User from '../src/models/User';
import { TaxEngineSettings, TaxRegistration, TaxRuleModel } from '../src/models/TaxEngine';
import financeTax from '../src/routes/financeTax';

// The router checks the login and the Tax Management permission itself; these lookups would need a database.
require('../src/services/tokenRevocation').isTokenRevoked = async () => false;
require('../src/services/workspaceAccess').isWorkspaceSuspended = async () => false;
require('../src/services/singleSession').mayUseWorkspace = async () => true;
process.env.JWT_SECRET ||= 'test-secret';

test('tax simulator requires an explicit tax type and applies only that type', async t => {
  const workspaceId = '65f0a0a0a0a0a0a0a0a0a0a0';
  const app = express();
  app.use(express.json());
  app.use(financeTax);
  const token = jwt.sign({ id: workspaceId, accountType: 'owner' }, process.env.JWT_SECRET!);
  const request = (target: express.Express) => supertest.agent(target).set('Authorization', `Bearer ${token}`);
  await supertest(app).get('/simulate/tax-types').expect(401); // no login, no access
  const query = (row: unknown) => ({ select: () => ({ lean: async () => row }) });
  const rule = (taxType: string, ratePercent: number) => ({
    _id: taxType, taxType, country: 'ID', registrationId: 'reg', treatment: 'standard',
    effectiveFrom: '2026-12-01', priority: 0, components: [{ code: taxType, ratePercent, base: 'taxable' }],
  });
  t.mock.method(TaxEngineSettings, 'findOne', () => query(null));
  t.mock.method(User, 'findById', () => query({ business: { country: 'ID' } }));
  t.mock.method(TaxRegistration, 'find', () => ({
    lean: async () => [{ _id: 'reg', country: 'ID', validFrom: '2026-12-01' }],
  }));
  t.mock.method(TaxRuleModel, 'find', (filter: { status: string }) => ({
    lean: async () => filter.status === 'draft' ? [rule('PREVIEW', 8)] : [rule('CUSTOM', 6), rule('OTHER', 10)],
  }));
  t.mock.method(TaxRuleModel, 'distinct', (_field: string, filter: { workspaceId: unknown; status: { $in: string[] } }) => {
    assert.equal(String(filter.workspaceId), workspaceId);
    return Promise.resolve(filter.status.$in.includes('draft') ? ['PREVIEW', 'OTHER', 'CUSTOM'] : ['OTHER', 'CUSTOM']);
  });

  assert.deepEqual((await request(app).get('/simulate/tax-types')).body.items, ['CUSTOM', 'OTHER']);
  assert.deepEqual((await request(app).get('/simulate/tax-types?includeDrafts=true')).body.items, ['CUSTOM', 'OTHER', 'PREVIEW']);
  const input = { date: '2026-12-16', currency: 'INR', buyer: { country: 'ID' }, lines: [{ quantity: 1, unitPrice: 1000 }] };
  const missing = await request(app).post('/simulate').send(input).expect(422);
  assert.equal(missing.body.code, 'TAX_INVALID');
  await request(app).post('/simulate').send({ ...input, taxType: '' }).expect(422);
  const selected = await request(app).post('/simulate').send({ ...input, taxType: 'CUSTOM' }).expect(200);
  assert.equal(selected.body.evaluation.totals.taxMinor, 6000);
  assert.equal(selected.body.evaluation.totals.totalMinor, 106000);
  assert.equal((await request(app).post('/simulate').send({ ...input, taxType: 'PREVIEW' })).body.code, 'TAX_TYPE_UNAVAILABLE');
  const draft = await request(app).post('/simulate').send({ ...input, taxType: 'PREVIEW', includeDrafts: true }).expect(200);
  assert.equal(draft.body.evaluation.totals.taxMinor, 8000);
});
