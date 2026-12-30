/** Shared setup for billing / payments integration tests. */
import { as, expectStatus } from './api';
import { createOwner, createSuperAdmin } from './factories';
import { seedPlans } from '../../src/services/entitlementService';
import { seedModules } from '../../src/services/payments/catalogService';

export const SELLER = {
  legalName: 'Cubigent Technologies Pvt Ltd', gstin: '07AAACC1206D1ZM', pan: 'AAACC1206D', address: '12 Nehru Place',
  city: 'New Delhi', state: 'Delhi', stateCode: '07', postalCode: '110019', sacCode: '998314', signatoryName: 'A. Signatory', email: 'billing@cubigent.test',
};
export const BUYER_DELHI = { legalName: 'Acme Pvt Ltd', country: 'India', address: '1 MG Road', city: 'New Delhi', state: 'Delhi', stateCode: '07', postalCode: '110001' };
export const BUYER_PUNE = { legalName: 'Beta LLP', country: 'India', address: '2 FC Road', city: 'Pune', state: 'Maharashtra', stateCode: '27', postalCode: '411004' };

/** Seeds plans + modules and sets INR prices: seat ₹299, CRM ₹999, HRMS ₹499 per month. */
export async function billingCatalog() {
  await seedPlans();
  await seedModules();
  const sa = await createSuperAdmin();
  const s = as(sa.token);
  expectStatus(await s.put('/api/superadmin/billing/modules/crm/prices').send({ currency: 'INR', monthlyMinor: 99900 }), 201);
  expectStatus(await s.put('/api/superadmin/billing/modules/hrms/prices').send({ currency: 'INR', monthlyMinor: 49900 }), 201);
  expectStatus(await s.put('/api/superadmin/billing/pricing-settings/seat-prices').send({ currency: 'INR', monthlyMinor: 29900 }), 201);
  expectStatus(await s.put('/api/superadmin/billing/seller-profile').send(SELLER), 200);
  return { sa, s };
}

export async function payingOwner(details: Record<string, any> = BUYER_DELHI, overrides: Record<string, any> = {}) {
  const owner = await createOwner(overrides);
  const t = as(owner.token);
  expectStatus(await t.put('/api/billing/details').send(details), 200);
  return { owner, t };
}

/**
 * Webhook deliveries kick a background worker (setImmediate). Wait until every
 * stored event has left 'received' / 'processing' so assertions see the result
 * and the worker never outlives the test.
 */
export async function drainWebhooks(timeoutMs = 5000): Promise<void> {
  const { default: PaymentWebhookEvent } = await import('../../src/models/PaymentWebhookEvent');
  const { processWebhookQueue } = await import('../../src/services/payments/webhookQueue');
  const until = Date.now() + timeoutMs;
  for (;;) {
    await processWebhookQueue();
    const busy = await PaymentWebhookEvent.countDocuments({ status: { $in: ['received', 'processing'] } });
    if (!busy || Date.now() > until) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}
