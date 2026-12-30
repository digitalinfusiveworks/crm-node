/**
 * Demo gateway — a stand-in for Razorpay / Cashfree / PayPal while demo payments are on
 * (config/payments.ts demoPaymentsEnabled(), e.g. on crm.keywordsfly.com).
 *
 * It never talks to an outside system and needs no keys. Checkout hands the browser a
 * `{ demo: true }` session, the front end opens a dummy payment window, and the person
 * presses "Payment successful" or "Payment failed". That choice is stored on a DemoPayment
 * row (POST /api/billing/demo/complete) and is what fetchOrder / fetchMandate report back,
 * so everything after it — finalizePayment, invoices, plan activation, add-ons, failed-payment
 * history, the dunning flow — is the exact code a real payment goes through.
 *
 * Monthly renewals are charged against the demo mandate and always settle as paid.
 */
import { randomBytes } from 'crypto';
import DemoPayment, { IDemoPayment } from '../../../models/DemoPayment';
import type { GatewayCode } from '../../../config/payments';
import {
  PaymentGatewayAdapter, NormalizedPayment, NormalizedMandate, NormalizedSubscription, GatewayUnsupportedError,
} from '../types';

const rid = (prefix: string) => `${prefix}_demo_${randomBytes(8).toString('hex')}`;

function paymentFrom(doc: IDemoPayment): NormalizedPayment {
  const base = {
    orderId: doc.reference,
    merchantRef: doc.intentId,
    amountMinor: doc.amountMinor,
    currency: doc.currency,
    method: doc.method || 'demo',
  };
  if (doc.outcome === 'success') {
    return { ...base, paymentId: doc.paymentId, status: 'succeeded', paidAt: doc.completedAt || new Date() };
  }
  if (doc.outcome === 'failed') {
    return {
      ...base, paymentId: doc.paymentId, status: 'failed',
      errorCode: 'DEMO_PAYMENT_FAILED', errorMessage: 'The demo payment was marked as failed.',
    };
  }
  return { orderId: doc.reference, status: 'pending' };
}

const noLiveSubscriptions = (what: string) => {
  throw new GatewayUnsupportedError(`Demo payments don't support ${what}.`);
};

export function demoAdapterFor(code: GatewayCode): PaymentGatewayAdapter {
  return {
    code,
    capabilities: {
      currencies: ['INR', 'USD'],
      trialWithMandate: true,
      planChangeInPlace: false,
      cancelAtCycleEnd: true,
      partialRefunds: true,
      checkoutMode: 'sdk',
      // Monthly plans run on our own recurring engine for every demo gateway (PayPal included).
      merchantInitiatedRecurring: true,
    },

    isConfigured: () => true,

    ensurePlan: async (_ctx, plan) => ({ gatewayPlanId: `demo_plan_${plan.priceId}` }),
    createSubscription: async () => noLiveSubscriptions('gateway-run subscriptions'),
    changeSubscriptionPlan: async () => noLiveSubscriptions('in-place plan changes'),
    fetchSubscription: async (_ctx, id): Promise<NormalizedSubscription> => ({ id, status: 'active', rawStatus: 'demo' }),
    cancelSubscription: async (_ctx, id): Promise<NormalizedSubscription> => ({ id, status: 'cancelled', rawStatus: 'demo' }),

    // ── one-time orders ──
    async createOrder(ctx, input) {
      const reference = rid('order');
      await DemoPayment.create({
        reference, kind: 'order', gateway: code, workspaceId: input.customer.workspaceId, intentId: input.intentId,
        amountMinor: input.amountMinor, currency: input.currency,
      });
      return {
        orderId: reference,
        checkout: {
          gateway: code,
          mode: 'sdk',
          kind: 'order',
          reference,
          amountMinor: input.amountMinor,
          currency: input.currency,
          allowedMethods: ['upi', 'netbanking', 'card'],
          payload: {
            demo: true,
            reference,
            amount: input.amountMinor,
            currency: input.currency,
            name: ctx.brandName,
            description: input.description,
            prefill: { name: input.customer.name, email: input.customer.email },
          },
        },
      };
    },

    async fetchOrder(_ctx, orderId) {
      const doc = await DemoPayment.findOne({ reference: orderId });
      return doc ? paymentFrom(doc) : { orderId, status: 'pending' };
    },

    async fetchPayment(_ctx, paymentId) {
      const doc = await DemoPayment.findOne({ paymentId });
      return doc ? paymentFrom(doc) : { paymentId, status: 'succeeded' };
    },

    // The browser's "callback": proves the dummy window was completed, nothing more. The truth is
    // re-read through fetchOrder / fetchMandate like for any gateway.
    async verifyCheckoutCallback(_ctx, payload) {
      const reference = String(payload.demo_reference || '');
      if (!reference) return { ok: false };
      const doc = await DemoPayment.findOne({ reference, gateway: code });
      if (!doc || doc.outcome === 'pending') return { ok: false };
      return { ok: true, reference: doc.reference, paymentId: doc.paymentId };
    },

    async refund(_ctx, input) {
      return { refundId: rid('rfnd'), paymentId: input.paymentId, amountMinor: input.amountMinor, status: 'succeeded' };
    },

    verifyWebhook: async () => false,
    parseWebhook: () => ({ eventId: '', rawType: '', events: [] }),

    // ── auto-pay mandates ──
    async createMandate(ctx, input) {
      const reference = rid('mandate');
      const customerId = `cust_demo_${input.customer.workspaceId}`;
      const method = input.method || 'upi';
      await DemoPayment.create({
        reference, kind: 'mandate', gateway: code, workspaceId: input.customer.workspaceId,
        amountMinor: 0, currency: input.currency, maxAmountMinor: input.maxAmountMinor, method, customerId,
      });
      return {
        mandate: { reference, customerId, status: 'pending', method, maxAmountMinor: input.maxAmountMinor, authAmountMinor: 0 },
        checkout: {
          gateway: code,
          mode: 'sdk',
          kind: 'mandate',
          reference,
          amountMinor: 0,
          currency: input.currency,
          allowedMethods: [method],
          payload: {
            demo: true,
            mandate: true,
            reference,
            amount: 0,
            maxAmount: input.maxAmountMinor,
            currency: input.currency,
            name: ctx.brandName,
            description: input.description,
            method,
            prefill: { name: input.customer.name, email: input.customer.email },
          },
        },
      };
    },

    async fetchMandate(_ctx, reference): Promise<NormalizedMandate> {
      const doc = await DemoPayment.findOne({ reference, kind: 'mandate' });
      if (!doc) return { reference, status: 'pending', rawStatus: 'unknown_reference' };
      if (doc.outcome === 'success') {
        return {
          reference, mandateId: `token_${doc.reference}`, customerId: doc.customerId, status: 'active', rawStatus: 'confirmed',
          method: doc.method, maxAmountMinor: doc.maxAmountMinor, authAmountMinor: 0,
        };
      }
      if (doc.outcome === 'failed') return { reference, customerId: doc.customerId, status: 'failed', rawStatus: 'rejected', method: doc.method };
      return { reference, customerId: doc.customerId, status: 'pending', rawStatus: 'awaiting_authorisation', method: doc.method };
    },

    // Idempotent per intent, like the real adapters: a retry finds the charge already raised.
    async chargeMandate(_ctx, input) {
      const reference = `order_demo_c_${input.intentId}`;
      let doc = await DemoPayment.findOne({ reference });
      if (!doc) {
        doc = await DemoPayment.create({
          reference, kind: 'charge', gateway: code, workspaceId: input.customer.workspaceId, intentId: input.intentId,
          amountMinor: input.amountMinor, currency: input.currency, method: 'demo',
          outcome: 'success', paymentId: `pay_demo_c_${input.intentId}`, completedAt: new Date(),
        }).catch(async (err) => {
          if ((err as { code?: number }).code === 11000) return DemoPayment.findOne({ reference });
          throw err;
        });
      }
      return { orderId: reference, paymentId: doc?.paymentId, status: 'succeeded' };
    },

    revokeMandate: async () => undefined,
  };
}
