/**
 * "Manual" gateway — Enterprise deals and offline payments (bank transfer,
 * cheque). Nothing talks to an outside system: the SuperAdmin records the
 * payment (POST /api/superadmin/billing/subscriptions/:workspaceId/payments)
 * and the rest of the pipeline (ledger, invoice, partner event) is the same
 * as for any gateway. Customers never see it at checkout.
 */
import { PaymentGatewayAdapter, GatewayUnsupportedError } from '../types';

const notAvailable = (what: string) => { throw new GatewayUnsupportedError(`Manual billing has no ${what}; record payments from the SuperAdmin console.`); };

export const manualAdapter: PaymentGatewayAdapter = {
  code: 'manual',
  capabilities: {
    currencies: ['INR', 'USD'],
    trialWithMandate: false,
    planChangeInPlace: true,
    cancelAtCycleEnd: true,
    partialRefunds: true,
    checkoutMode: 'redirect',
    merchantInitiatedRecurring: false,
  },
  createMandate: async () => notAvailable('mandates'),
  fetchMandate: async () => notAvailable('mandates'),
  chargeMandate: async () => notAvailable('mandates'),
  revokeMandate: async () => undefined,
  fetchPayment: async (_ctx, paymentId) => ({ paymentId, status: 'succeeded' }),
  isConfigured: () => true,
  ensurePlan: async (_ctx, plan) => ({ gatewayPlanId: `manual:${plan.priceId}` }),
  createSubscription: async () => notAvailable('checkout'),
  fetchSubscription: async (_ctx, id) => ({ id, status: 'active', rawStatus: 'manual' }),
  changeSubscriptionPlan: async (_ctx, id) => ({ id, status: 'active', rawStatus: 'manual' }),
  cancelSubscription: async (_ctx, id) => ({ id, status: 'cancelled', rawStatus: 'manual' }),
  createOrder: async () => notAvailable('checkout'),
  fetchOrder: async (_ctx, orderId) => ({ orderId, status: 'pending' }),
  verifyCheckoutCallback: async () => ({ ok: false }),
  // Money goes back by bank transfer; this only records it.
  refund: async (_ctx, input) => ({ refundId: `manual_${input.idempotencyKey}`, paymentId: input.paymentId, amountMinor: input.amountMinor, status: 'succeeded' }),
  verifyWebhook: async () => false,
  parseWebhook: () => ({ eventId: '', rawType: '', events: [] }),
};
