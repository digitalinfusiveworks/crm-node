import test from 'node:test';
import assert from 'node:assert/strict';
import DemoPayment from '../src/models/DemoPayment';
import PaymentGatewayConfig from '../src/models/PaymentGatewayConfig';
import { demoPaymentsEnabled, demoGateways } from '../src/config/payments';
import { completeDemoPayment } from '../src/services/payments/demoPayments';

const gatewayRegistry = require('../src/services/payments/gatewayRegistry');
const BillingAuditLog = require('../src/models/BillingAuditLog').default;

function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const keys = ['APP_URL', 'PUBLIC_APP_URL', 'CLIENT_URL', 'DEMO_PAYMENTS', 'DEMO_PAYMENT_HOSTS', 'DEMO_PAYMENT_GATEWAYS', 'PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_TEST_CLIENT_ID', 'PAYPAL_TEST_CLIENT_SECRET'];
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, env);
  const restore = () => { for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } };
  return Promise.resolve(fn()).finally(restore);
}

test('demo mode follows the app URL host from .env', async () => {
  await withEnv({ APP_URL: 'https://crm.keywordsfly.com' }, () => assert.equal(demoPaymentsEnabled(), true));
  await withEnv({ CLIENT_URL: 'https://crm.keywordsfly.com/' }, () => assert.equal(demoPaymentsEnabled(), true));
  await withEnv({ APP_URL: 'https://app.cubigent.com' }, () => assert.equal(demoPaymentsEnabled(), false));
  await withEnv({ APP_URL: 'http://localhost:5173' }, () => assert.equal(demoPaymentsEnabled(), false));
  await withEnv({}, () => assert.equal(demoPaymentsEnabled(), false));
  await withEnv({ APP_URL: 'https://crm.keywordsfly.com', DEMO_PAYMENTS: 'false' }, () => assert.equal(demoPaymentsEnabled(), false));
  await withEnv({ APP_URL: 'https://app.cubigent.com', DEMO_PAYMENTS: 'true' }, () => assert.equal(demoPaymentsEnabled(), true));
  await withEnv({ APP_URL: 'https://x.test', DEMO_PAYMENT_HOSTS: 'x.test' }, () => assert.equal(demoPaymentsEnabled(), true));
});

test('the adapter is the demo one only in demo mode', async () => {
  await withEnv({ APP_URL: 'https://crm.keywordsfly.com' }, () => assert.equal(gatewayRegistry.getAdapter('razorpay').capabilities.merchantInitiatedRecurring, true));
  await withEnv({ APP_URL: 'https://crm.keywordsfly.com' }, () => assert.equal(gatewayRegistry.getAdapter('paypal').capabilities.merchantInitiatedRecurring, true));
  await withEnv({ APP_URL: 'https://app.cubigent.com' }, () => assert.equal(gatewayRegistry.getAdapter('paypal').capabilities.merchantInitiatedRecurring, false));
});

const stubFind = (rows: any[]) => { (PaymentGatewayConfig as any).find = () => ({ lean: async () => rows }); };

test('PayPal is listed as "Coming soon" without keys, Razorpay stays usable in demo mode', async () => {
  const orig = (PaymentGatewayConfig as any).find;
  try {
    stubFind([]);
    await withEnv({ APP_URL: 'https://crm.keywordsfly.com' }, async () => {
      const c = await gatewayRegistry.gatewayChoices('INR');
      assert.deepEqual(c.map((x: any) => x.code), ['razorpay', 'paypal']);
      assert.equal(c[0].available, true);
      const pp = c[1];
      assert.equal(pp.available, false);
      assert.equal(pp.comingSoon, true);
      assert.equal(pp.reason, 'coming_soon');
    });
    // Keys added → PayPal turns on by itself (USD).
    await withEnv({ APP_URL: 'https://crm.keywordsfly.com', PAYPAL_CLIENT_ID: 'a', PAYPAL_CLIENT_SECRET: 'b', PAYPAL_TEST_CLIENT_ID: 'a', PAYPAL_TEST_CLIENT_SECRET: 'b' }, async () => {
      const usd = await gatewayRegistry.gatewayChoices('USD');
      assert.equal(usd.find((x: any) => x.code === 'paypal').available, true);
      const inr = await gatewayRegistry.gatewayChoices('INR');
      const pp = inr.find((x: any) => x.code === 'paypal');
      assert.equal(pp.available, false);
      assert.equal(pp.reason, 'currency');
      assert.equal(pp.comingSoon, false);
    });
  } finally { (PaymentGatewayConfig as any).find = orig; }
});

test('demo adapter: order → pending until the window answers, then paid or failed', async () => {
  const store = new Map<string, any>();
  const o = { create: (DemoPayment as any).create, findOne: (DemoPayment as any).findOne };
  (DemoPayment as any).create = async (d: any) => { const doc = { outcome: 'pending', ...d }; store.set(d.reference, doc); return doc; };
  (DemoPayment as any).findOne = async (q: any) => [...store.values()].find((d) => Object.entries(q).every(([k, v]) => d[k] === v)) || null;
  try {
    await withEnv({ APP_URL: 'https://crm.keywordsfly.com' }, async () => {
      const a = gatewayRegistry.getAdapter('razorpay');
      const { orderId, checkout } = await a.createOrder({ brandName: 'Cubigent' }, { intentId: 'i1', amountMinor: 35282, currency: 'INR', description: 'x', customer: { workspaceId: 'ws1', name: 'T', email: 't@x.test' }, returnUrl: '' });
      assert.equal(checkout.payload.demo, true);
      assert.deepEqual(await a.fetchOrder({}, orderId), { orderId, status: 'pending' });
      assert.equal((await a.verifyCheckoutCallback({}, { demo_reference: orderId })).ok, false, 'not answered yet');

      store.get(orderId).outcome = 'success'; store.get(orderId).paymentId = 'pay_demo_1';
      const paid = await a.fetchOrder({}, orderId);
      assert.equal(paid.status, 'succeeded');
      assert.equal(paid.amountMinor, 35282);
      assert.equal(paid.merchantRef, 'i1');
      assert.equal((await a.verifyCheckoutCallback({}, { demo_reference: orderId })).ok, true);

      store.get(orderId).outcome = 'failed';
      assert.equal((await a.fetchOrder({}, orderId)).status, 'failed');
    });
  } finally { Object.assign(DemoPayment as any, o); }
});

test('demo adapter: mandate becomes active on success and failed on failure; charges settle paid once', async () => {
  const store = new Map<string, any>();
  const o = { create: (DemoPayment as any).create, findOne: (DemoPayment as any).findOne };
  (DemoPayment as any).create = async (d: any) => { const doc = { outcome: 'pending', ...d }; store.set(d.reference, doc); return doc; };
  (DemoPayment as any).findOne = async (q: any) => [...store.values()].find((d) => Object.entries(q).every(([k, v]) => d[k] === v)) || null;
  try {
    await withEnv({ APP_URL: 'https://crm.keywordsfly.com' }, async () => {
      const a = gatewayRegistry.getAdapter('razorpay');
      const { mandate } = await a.createMandate({ brandName: 'C' }, { customer: { workspaceId: 'ws1', name: 'T', email: 'e' }, reference: 's1', currency: 'INR', maxAmountMinor: 100000, description: 'd', returnUrl: '' });
      assert.equal((await a.fetchMandate({}, mandate.reference)).status, 'pending');
      store.get(mandate.reference).outcome = 'success';
      const m = await a.fetchMandate({}, mandate.reference);
      assert.equal(m.status, 'active');
      assert.ok(m.mandateId);
      store.get(mandate.reference).outcome = 'failed';
      assert.equal((await a.fetchMandate({}, mandate.reference)).status, 'failed');

      const c1 = await a.chargeMandate({}, { intentId: 'int9', amountMinor: 5000, currency: 'INR', customer: { workspaceId: 'ws1' } });
      const c2 = await a.chargeMandate({}, { intentId: 'int9', amountMinor: 5000, currency: 'INR', customer: { workspaceId: 'ws1' } });
      assert.equal(c1.status, 'succeeded');
      assert.equal(c1.paymentId, c2.paymentId, 'idempotent per intent');
    });
  } finally { Object.assign(DemoPayment as any, o); }
});

test('the completion endpoint is closed outside demo mode and checks the workspace', async () => {
  const doc: any = { _id: 'd1', workspaceId: 'ws1', outcome: 'pending', kind: 'order', amountMinor: 1, currency: 'INR' };
  const o = { findOne: (DemoPayment as any).findOne, fou: (DemoPayment as any).findOneAndUpdate, audit: BillingAuditLog.create };
  (DemoPayment as any).findOne = async () => doc;
  (DemoPayment as any).findOneAndUpdate = async (_q: any, u: any) => Object.assign(doc, u.$set);
  BillingAuditLog.create = async (e: any) => e;
  try {
    await withEnv({ APP_URL: 'https://app.cubigent.com' }, async () => {
      await assert.rejects(completeDemoPayment('ws1', 'owner:1', { reference: 'r', outcome: 'success' }), (e: any) => e.status === 404);
    });
    await withEnv({ APP_URL: 'https://crm.keywordsfly.com' }, async () => {
      await assert.rejects(completeDemoPayment('other', 'o', { reference: 'r', outcome: 'success' }), (e: any) => e.status === 404);
      await assert.rejects(completeDemoPayment('ws1', 'o', { reference: 'r', outcome: 'maybe' }), (e: any) => e.status === 400);
      const out = await completeDemoPayment('ws1', 'o', { reference: 'r', outcome: 'failed' });
      assert.equal(out.outcome, 'failed');
      assert.match(doc.paymentId, /^payfail_demo_/);
      const again = await completeDemoPayment('ws1', 'o', { reference: 'r', outcome: 'success' });
      assert.equal(again.outcome, 'failed', 'one answer per payment');
    });
  } finally { Object.assign(DemoPayment as any, { findOne: o.findOne, findOneAndUpdate: o.fou }); BillingAuditLog.create = o.audit; }
  assert.ok(demoGateways().includes('razorpay'));
});
