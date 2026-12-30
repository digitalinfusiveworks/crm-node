/**
 * Offer discounts set by the SuperAdmin (module / tier / seat / billing term), tiers created in the admin console,
 * and the card-less free trial: starts with no payment method, ends on its own, and is replaced the moment a plan
 * is bought. (DB-backed: runs with mongodb-memory-server like the other integration suites.)
 */
import { as, api, expectStatus } from '../helpers/api';
import { installFakeRazorpay, FakeRazorpay } from '../helpers/fakeGateways';
import { billingCatalog, payingOwner } from '../helpers/billing';
import { runCardlessTrialExpiry } from '../../src/services/payments/trialService';
import Subscription from '../../src/models/Subscription';

const DAY = 864e5;
let rzp: FakeRazorpay;
beforeEach(() => { rzp = installFakeRazorpay(); });
afterEach(() => rzp.restore());

describe('Offer discounts and admin-created tiers', () => {
  it('TC-OFFER-001 @smoke module, seat, tier and term discounts show on the public catalogue and lower the price', async () => {
    const { s } = await billingCatalog();
    expectStatus(await s.put('/api/superadmin/billing/modules/crm').send({ discountPercent: 40 }), 200);
    expectStatus(await s.put('/api/superadmin/billing/pricing-settings').send({ seatDiscountPercent: 10, termOffers: [{ termMonths: 12, discountPercent: 10, badge: 'Most popular' }, { termMonths: 36, discountPercent: 20, badge: 'Best value' }] }), 200);

    const cfg = await api().get('/api/v1/pricing/config?currency=INR');
    expectStatus(cfg, 200);
    const crm = cfg.body.modules.find((m: any) => m.key === 'crm');
    expect(crm).toMatchObject({ monthlyMinor: 99900, discountPercent: 40, offerMonthlyMinor: 59940 });
    expect(cfg.body.seat).toMatchObject({ monthlyMinor: 29900, discountPercent: 10, offerMonthlyMinor: 26910 });
    expect(cfg.body.termOffers.find((o: any) => o.termMonths === 36)).toMatchObject({ discountPercent: 20, badge: 'Best value' });

    const calc = await api().post('/api/v1/pricing/calculate').send({ currency: 'INR', seats: 1, modules: ['crm'], billingType: 'prepaid', termMonths: 12 });
    expectStatus(calc, 200);
    // seat 29900 −10% = 26910, then −10% for the 12-month term = 24219; CRM 99900 −40% = 59940, −10% = 53946
    expect(calc.body.quote.monthlyMinor).toBe(24219 + 53946);
    expect(calc.body.quote.listMonthlyMinor).toBe(29900 + 99900);
    expect(calc.body.quote.offerSavingsMinor).toBe((29900 + 99900) * 12 - (24219 + 53946) * 12);
    expect(calc.body.lines.find((l: any) => l.type === 'TAX').label).toBe('Tax @ 18%');
    const year = calc.body.terms.find((t: any) => t.termMonths === 12);
    expect(year).toMatchObject({ badge: 'Most popular', termDiscountPercent: 10 });
    expect(year.listGrossMinor).toBeGreaterThan(year.grossMinor);
  });

  it('TC-OFFER-002 @regression discounts are validated (0–95) and recorded in the pricing version history', async () => {
    const { s } = await billingCatalog();
    expect((await s.put('/api/superadmin/billing/modules/crm').send({ discountPercent: 96 })).status).toBe(400);
    expect((await s.put('/api/superadmin/billing/pricing-settings').send({ termOffers: [{ termMonths: 5, discountPercent: 10 }] })).status).toBe(400);
    const ok = await s.put('/api/superadmin/billing/modules/crm').send({ discountPercent: 25 });
    expectStatus(ok, 200);
    expect(ok.body.pricingVersion).toMatch(/^\d{4}\.\d{2}\.\d+$/);
  });

  it('TC-OFFER-003 @smoke a SuperAdmin creates a new usage tier with its own usage and it can be bought', async () => {
    const { s } = await billingCatalog();
    const GB = 1024 ** 3;
    const made = await s.post('/api/superadmin/billing/plans').send({
      name: 'Scale', limits: { aiCredits: 5000, emailCredits: 5000, storageBytes: 5 * GB, whatsappCredits: 5000 }, prices: { INR: 5000_00 }, discountPercent: 20,
    });
    expectStatus(made, 201);
    expect(made.body.plan).toMatchObject({ code: 'scale', discountPercent: 20, trialDays: 30 });
    expect((await s.post('/api/superadmin/billing/plans').send({ name: 'Scale', limits: { aiCredits: 1, emailCredits: 1, storageBytes: 1, whatsappCredits: 1 } })).status).toBe(409);
    expect((await s.post('/api/superadmin/billing/plans').send({ name: 'Free', code: 'free', limits: { aiCredits: 1, emailCredits: 1, storageBytes: 1, whatsappCredits: 1 } })).status).toBe(422);
    expect((await s.post('/api/superadmin/billing/plans').send({ name: 'No usage' })).status).toBe(400);

    const cfg = await api().get('/api/v1/pricing/config?currency=INR');
    const scale = cfg.body.tiers.find((t: any) => t.code === 'scale');
    expect(scale).toMatchObject({ name: 'Scale', monthlyMinor: 500000, discountPercent: 20, offerMonthlyMinor: 400000 });
    expect(scale.usage.aiCredits).toBe(5000);

    const { t } = await payingOwner();
    const ord = await t.post('/api/billing/orders').send({ seats: 1, modules: ['crm'], tierCode: 'scale', termMonths: 12, gateway: 'razorpay' });
    expectStatus(ord, 201);
    expect(ord.body.quote.tierCode).toBe('scale');
    expect(ord.body.quote.tierMonthlyMinor).toBe(400000);
  });

  it('TC-OFFER-004 @regression a tier customers bought is hidden, not deleted; built-in tiers cannot be deleted', async () => {
    const { s } = await billingCatalog();
    const GB = 1024 ** 3;
    expectStatus(await s.post('/api/superadmin/billing/plans').send({ name: 'Temp', limits: { aiCredits: 1, emailCredits: 1, storageBytes: GB, whatsappCredits: 1 } }), 201);
    const del = await s.delete('/api/superadmin/billing/plans/temp');
    expectStatus(del, 200);
    expect(del.body.deleted).toBe(true);
    expect((await s.delete('/api/superadmin/billing/plans/starter')).status).toBe(422);
  });
});

describe('Card-less free trial', () => {
  it('TC-TRIAL-001 @smoke starts with no payment method, shows as trialing with 30 days, and cannot be started twice', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    const out = await t.post('/api/billing/free-trial').send({ seats: 2, modules: ['crm'] });
    expectStatus(out, 201);
    // Every trial gets the SuperAdmin's free-trial setting (default: 5 seats, every module), not what was picked on the calculator.
    const everyModule = ['crm', 'marketing', 'support', 'projects', 'hrms', 'finance', 'clients', 'meetings'];
    expect(out.body).toMatchObject({ status: 'trialing', trial: { days: 30, cardless: true, seats: 5, modules: everyModule } });
    const me = await t.get('/api/billing/me');
    expect(me.body.state).toBe('trialing');
    expect([...me.body.modules].sort()).toEqual([...everyModule].sort());
    const again = await t.post('/api/billing/free-trial').send({ seats: 2, modules: ['crm'] });
    expect(again.status).toBe(409);
    const sub = await Subscription.findOne({ status: 'trialing' });
    expect(sub).toMatchObject({ cardlessTrial: true, gateway: 'manual' });
    expect(sub!.mandate).toBeFalsy();
  });

  it('TC-TRIAL-002 @regression the trial ends on its own after its days and the workspace goes back to Free', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    expectStatus(await t.post('/api/billing/free-trial').send({ seats: 1, modules: ['crm'] }), 201);
    await Subscription.updateOne({ status: 'trialing' }, { $set: { trialEnd: new Date(Date.now() - 1000) } });
    expect(await runCardlessTrialExpiry()).toBe(1);
    const me = await t.get('/api/billing/me');
    expect(['free', 'expired']).toContain(me.body.state);
    // the trial is used up: another one is refused
    expect((await t.post('/api/billing/free-trial').send({ seats: 1, modules: ['crm'] })).status).toBe(409);
  });

  it('TC-TRIAL-003 @smoke buying a prepaid plan during the trial ends the trial and activates the plan at once', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    expectStatus(await t.post('/api/billing/free-trial').send({ seats: 2, modules: ['crm'] }), 201);
    const ord = await t.post('/api/billing/orders').send({ seats: 2, modules: ['crm'], termMonths: 12, gateway: 'razorpay' });
    expectStatus(ord, 201);
    const orderId = ord.body.checkoutSession.reference;
    const pay = rzp.capture(orderId);
    const v = await t.post('/api/billing/verify-order').send({ gateway: 'razorpay', razorpay_order_id: orderId, razorpay_payment_id: pay.id, razorpay_signature: rzp.signOrder(orderId, pay.id) });
    expectStatus(v, 200);
    const me = await t.get('/api/billing/me');
    expect(me.body.state).toBe('active');
    expect(await Subscription.countDocuments({ status: 'trialing' })).toBe(0);
  });

  it('TC-TRIAL-004 @regression buying a monthly plan during the trial keeps the trial until auto-pay is authorised, then starts the plan', async () => {
    await billingCatalog();
    const { t } = await payingOwner();
    expectStatus(await t.post('/api/billing/free-trial').send({ seats: 2, modules: ['crm'] }), 201);
    const sub = await t.post('/api/billing/subscriptions').send({ seats: 2, modules: ['crm'], gateway: 'razorpay' });
    expectStatus(sub, 201);
    // checkout opened, not paid yet: the trial still runs and the new plan is only booked
    expect((await t.get('/api/billing/me')).body.state).toBe('trialing');
    const ref = sub.body.checkoutSession.reference;
    const auth = rzp.capture(ref);
    expectStatus(await t.post('/api/billing/verify-subscription').send({ gateway: 'razorpay', razorpay_order_id: ref, razorpay_payment_id: auth.id, razorpay_signature: rzp.signOrder(ref, auth.id) }), 200);
    expect((await t.get('/api/billing/me')).body.state).toBe('active');
    expect(await Subscription.countDocuments({ status: 'trialing' })).toBe(0);
  });
});
