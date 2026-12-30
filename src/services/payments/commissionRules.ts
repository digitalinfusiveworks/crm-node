/**
 * Which payments take part in the affiliate commission flow, and how they are numbered.
 *
 * DECISION: usage add-ons ("credit_topup") earn the partner NOTHING and are kept out of the payment
 * numbering. Everything else (plan payments, renewals, prepaid terms, plan changes, manual payments)
 * works exactly as before.
 *
 * Why the numbering matters: the partner service pays "recurring" commission only up to payment N
 * (12 by default) and judges "recurring" by this number. If an add-on took a number, the customer would
 * reach the limit sooner and the affiliate would lose commission on a later plan renewal. The same
 * number also decides whether the first PLAN payment counts as the first payment, so an add-on bought
 * during the free trial would have turned the first plan payment into a "recurring" one.
 *
 * Kept as pure functions so the rule can be tested without the payment transaction (which needs a
 * MongoDB replica set).
 */
import { BillingPaymentPurpose } from '../../models/BillingPayment';

/** Payments that never reach the partner service. */
const NOT_COMMISSIONABLE: readonly BillingPaymentPurpose[] = ['credit_topup'];

export function isCommissionable(purpose: BillingPaymentPurpose | string | undefined | null): boolean {
  return !NOT_COMMISSIONABLE.includes(purpose as BillingPaymentPurpose);
}

/**
 * The payment's number in the workspace's commission sequence: 1 for the first, 2 for the second...
 * 0 means "not part of the sequence" (add-ons). `capturedBefore` is how many numbered payments exist.
 */
export function paymentIndexFor(purpose: BillingPaymentPurpose | string | undefined | null, capturedBefore: number): number {
  return isCommissionable(purpose) ? capturedBefore + 1 : 0;
}

export interface InvoicePaidFacts {
  purpose: BillingPaymentPurpose | string;
  workspaceId: string;
  gatewayPaymentId: string;
  planCode?: string;
  invoiceId: string;
  subscriptionId?: string;
  /** Payment amount before GST, in major units. */
  netAmount: number;
  currency: string;
  paidAt: Date;
  paymentIndex: number;
  billingType?: string;
  termMonths?: number;
}

/**
 * The `invoice.paid` message the partner service turns into a commission, or null when this payment
 * must not earn one. The shape is the contract with the partner service: do not change it lightly.
 */
export function invoicePaidPartnerEvent(f: InvoicePaidFacts) {
  if (!isCommissionable(f.purpose)) return null;
  return {
    eventId: `pay:${f.gatewayPaymentId}`,
    workspaceId: f.workspaceId,
    type: 'invoice.paid',
    data: {
      orgCode: f.workspaceId,
      plan: f.planCode ? f.planCode.charAt(0).toUpperCase() + f.planCode.slice(1) : 'Subscription',
      paymentId: f.gatewayPaymentId,
      invoiceId: f.invoiceId,
      subscriptionId: f.subscriptionId,
      amount: f.netAmount,
      currency: f.currency,
      period: f.paidAt.toISOString().slice(0, 7),
      isRecurring: f.paymentIndex > 1,
      paymentIndex: f.paymentIndex,
      // 'prepaid' = one payment covers the whole term (12/24/36 months); 'recurring' = billed monthly.
      billingType: f.billingType,
      termMonths: f.termMonths,
    },
  };
}
