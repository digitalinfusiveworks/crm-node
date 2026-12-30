/**
 * Payment gateway settings that are code, not data. Per-gateway on/off and
 * the default gateway live in the PaymentGatewayConfig collection so the
 * SuperAdmin can change them without a deploy.
 */
import type { BillingCurrency } from './plans';

export const GATEWAY_CODES = ['razorpay', 'cashfree', 'paypal', 'manual'] as const;
export type GatewayCode = typeof GATEWAY_CODES[number];

/** Gateways a customer can pick at checkout (manual is superadmin-only). */
export const CHECKOUT_GATEWAYS: GatewayCode[] = ['razorpay', 'cashfree', 'paypal'];

export const GATEWAY_LABELS: Record<GatewayCode, string> = {
  razorpay: 'Razorpay',
  cashfree: 'Cashfree',
  paypal: 'PayPal',
  manual: 'Manual / bank transfer',
};

export function isGatewayCode(v: unknown): v is GatewayCode {
  return typeof v === 'string' && (GATEWAY_CODES as readonly string[]).includes(v);
}

export type PaymentsMode = 'test' | 'live';
export function paymentsMode(): PaymentsMode {
  return process.env.PAYMENTS_MODE === 'live' ? 'live' : 'test';
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
}

/** Trial length. In test mode it may be set in MINUTES via BILLING_TRIAL_MINUTES to exercise "day 31". */
export function trialDurationMs(): number {
  const minutes = Number(process.env.BILLING_TRIAL_MINUTES);
  if (paymentsMode() === 'test' && Number.isFinite(minutes) && minutes > 0) return minutes * 60_000;
  return intEnv('BILLING_TRIAL_DAYS', 30, 1, 365) * 86_400_000;
}

export function graceDays(): number {
  return intEnv('BILLING_GRACE_DAYS', 7, 0, 60);
}

/** Days after the failed charge on which a pay-link reminder goes out (match the retry days). */
export const DUNNING_REMINDER_DAYS = [1, 3, 5];

/**
 * Our own recurring engine (BILLING_V2_PLAN.md §6.1): days after the FIRST
 * failed monthly charge on which the mandate is charged again. All inside the
 * 7-day grace period.
 */
export const CHARGE_RETRY_DAYS = [1, 3, 5];

/** Mandate ceiling = this × today's monthly total (configurable, plan §14.2). */
export function mandateCeilingMultiplier(): number {
  const n = Number(process.env.BILLING_MANDATE_MULTIPLIER);
  return Number.isFinite(n) && n >= 1 && n <= 10 ? n : 2;
}

/** Hours of notice before a debit (UPI Autopay requires ≥ 24 h). */
export const PRE_DEBIT_NOTICE_HOURS = 24;

/**
 * How long before the debit date we must CREATE the charge at the gateway.
 * UPI Autopay (Razorpay) and Cashfree on-demand debits execute only after the
 * gateway's own ≥ 24 h pre-debit notification, so they are raised 26 h early.
 * Card and eNACH charges execute when created, so they are raised on the day.
 */
export function chargeLeadMs(gateway: string, method?: string): number {
  if (gateway === 'cashfree') return 26 * 3_600_000;
  if (gateway === 'razorpay' && method === 'upi') return 26 * 3_600_000;
  return 0;
}

/** Prepaid term ending: reminders this many days before the end. */
export const PREPAID_EXPIRY_NOTICE_DAYS = [30, 7, 1];

/** Webhook worker: retry delays (ms) after each failed attempt, then dead-letter. */
export const WEBHOOK_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 3_600_000, 6 * 3_600_000, 24 * 3_600_000];
export const WEBHOOK_MAX_ATTEMPTS = 10;
export const WEBHOOK_LEASE_MS = 2 * 60_000;

/** Brand shown on checkout, invoices and emails: Cubigent by default; override with PRODUCT_NAME. */
export function productName(): string {
  return (process.env.PRODUCT_NAME || '').trim() || 'Cubigent';
}

/**
 * Company name printed on invoices, credit notes and their line items. Invoices are issued by
 * KeywordsFly (the seller), whatever product name the checkout shows. Override with INVOICE_BRAND_NAME.
 */
export function invoiceBrand(): string {
  return (process.env.INVOICE_BRAND_NAME || '').trim() || 'KeywordsFly';
}

/** Payment methods our custom checkout offers per gateway (plan §9). Cards always use the gateway's own card form. */
export const PAYMENT_METHODS: Record<'razorpay' | 'cashfree' | 'paypal', { oneTime: string[]; recurring: string[] }> = {
  razorpay: { oneTime: ['upi', 'netbanking', 'card'], recurring: ['upi', 'emandate', 'card'] },
  cashfree: { oneTime: ['upi', 'netbanking', 'card'], recurring: ['upi', 'enach', 'card'] },
  paypal:   { oneTime: ['paypal', 'card'],             recurring: ['paypal'] },
};

/** Days before trial end on which the "first charge coming" notice goes out. */
export const TRIAL_ENDING_NOTICE_DAYS = 3;

/** GST */
export const GST_RATE_PERCENT = 18;

/**
 * Card / UPI mandate auto-debit cap without additional factor authentication
 * (RBI e-mandate rules). Above this the customer is steered to eNACH. Kept in
 * env because RBI revises it — confirm the current figure before go-live.
 */
export function mandateAutoDebitLimitMinor(): number {
  return intEnv('MANDATE_AUTODEBIT_LIMIT_INR', 15_000, 1, 10_000_000) * 100;
}

/** Which currencies each gateway can bill subscriptions in. */
export const GATEWAY_CURRENCIES: Record<GatewayCode, BillingCurrency[]> = {
  razorpay: ['INR'],
  cashfree: ['INR'],
  paypal: ['USD'],
  manual: ['INR', 'USD'],
};

/** Circuit breaker: this many API errors inside the window hides a gateway for the cooldown. */
export const BREAKER = { errors: 5, windowMs: 5 * 60_000, cooldownMs: 10 * 60_000 };

export function appUrl(path = ''): string {
  const base = (process.env.APP_URL || process.env.PUBLIC_APP_URL || process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/+$/, '');
  return path ? `${base}${path.startsWith('/') ? '' : '/'}${path}` : base;
}

export function apiUrl(path = ''): string {
  const base = (process.env.API_PUBLIC_URL || `http://localhost:${process.env.PORT || 8000}`).replace(/\/+$/, '');
  return path ? `${base}${path.startsWith('/') ? '' : '/'}${path}` : base;
}

// ─── demo (fake) payments ──────────────────────────────────────────────────

/**
 * Demo payments: no gateway is ever called. Checkout opens a dummy payment window with
 * "Payment successful" / "Payment failed" buttons, and the rest of billing (invoices, plan
 * activation, add-ons, failed-payment history) runs exactly as for a real payment.
 *
 * It switches on by itself when the app URL in .env (APP_URL / PUBLIC_APP_URL / CLIENT_URL)
 * is one of DEMO_PAYMENT_HOSTS (default: crm.keywordsfly.com), so that server never uses the
 * Razorpay test keys. Override either way with DEMO_PAYMENTS=true|false.
 * Production (any other host) and localhost are untouched and keep using the real gateways.
 */
const DEFAULT_DEMO_HOSTS = ['crm.keywordsfly.com'];

function list(name: string, fallback: string[]): string[] {
  const raw = (process.env[name] || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return raw.length ? raw : fallback;
}

export function appHost(): string {
  try { return new URL(appUrl()).hostname.toLowerCase(); } catch { return ''; }
}

export function demoPaymentsEnabled(): boolean {
  const flag = (process.env.DEMO_PAYMENTS || '').trim().toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(flag)) return true;
  if (['false', '0', 'off', 'no'].includes(flag)) return false;
  const host = appHost();
  return !!host && list('DEMO_PAYMENT_HOSTS', DEFAULT_DEMO_HOSTS).includes(host);
}

/**
 * Gateways that count as "available" in demo mode even without keys (nothing real is called).
 * Default: Razorpay only. PayPal stays "Coming soon" until its keys are added, then it shows up
 * on its own (and is also run as a demo here).
 */
export function demoGateways(): GatewayCode[] {
  return list('DEMO_PAYMENT_GATEWAYS', ['razorpay']).filter(isGatewayCode) as GatewayCode[];
}
