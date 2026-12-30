import { GatewayCode, CHECKOUT_GATEWAYS, GATEWAY_CURRENCIES, GATEWAY_LABELS, demoPaymentsEnabled, demoGateways } from '../../config/payments';
import type { BillingCurrency } from '../../config/plans';
import { PaymentGatewayAdapter } from './types';
import { razorpayAdapter } from './gateways/razorpay';
import { cashfreeAdapter } from './gateways/cashfree';
import { paypalAdapter } from './gateways/paypal';
import { manualAdapter } from './gateways/manual';
import { demoAdapterFor } from './gateways/demo';
import { resolveContext } from './credentials';
import { isGatewayHealthy } from './health';
import PaymentGatewayConfig from '../../models/PaymentGatewayConfig';

/**
 * Adding a gateway = one adapter file + one line here + its credentials in
 * credentials.ts + a frontend checkout driver. Nothing else should change.
 */
const ADAPTERS: Record<GatewayCode, PaymentGatewayAdapter> = {
  razorpay: razorpayAdapter,
  cashfree: cashfreeAdapter,
  paypal: paypalAdapter,
  manual: manualAdapter,
};

const DEMO_ADAPTERS: Partial<Record<GatewayCode, PaymentGatewayAdapter>> = {};

/** The real adapter, whatever the mode — for "are the keys there?" questions. */
export function realAdapter(code: GatewayCode): PaymentGatewayAdapter {
  const a = ADAPTERS[code];
  if (!a) throw new Error(`Unknown payment gateway "${code}"`);
  return a;
}

/**
 * The adapter every payment call goes through. While demo payments are on, the three online
 * gateways are replaced by the demo adapter (no network, no keys); the manual gateway is untouched.
 */
export function getAdapter(code: GatewayCode): PaymentGatewayAdapter {
  if (code !== 'manual' && demoPaymentsEnabled()) {
    return (DEMO_ADAPTERS[code] ||= demoAdapterFor(code));
  }
  return realAdapter(code);
}

/** Has this gateway got what it needs to take payments here? Demo mode needs no keys for the demo gateways. */
export function gatewayConfigured(code: GatewayCode): boolean {
  if (demoPaymentsEnabled() && demoGateways().includes(code)) return true;
  return realAdapter(code).isConfigured(resolveContext(code));
}

export interface GatewayOption {
  code: GatewayCode;
  label: string;
  isDefault: boolean;
  checkoutMode: 'sdk' | 'redirect';
}

/**
 * Gateways checkout may offer for a currency (plan §3.4):
 * configured for the current mode, enabled by the SuperAdmin, bills in this
 * currency, and not tripped by the circuit breaker. Default first.
 */
export async function eligibleGateways(currency: BillingCurrency, opts: { needsTrial?: boolean } = {}): Promise<GatewayOption[]> {
  const configs = await PaymentGatewayConfig.find({}).lean();
  const byCode = new Map(configs.map((c) => [c.gateway, c]));
  const out: GatewayOption[] = [];
  for (const code of CHECKOUT_GATEWAYS) {
    const adapter = getAdapter(code);
    const cfg = byCode.get(code);
    if (cfg && cfg.enabled === false) continue;
    if (!GATEWAY_CURRENCIES[code].includes(currency)) continue;
    if (opts.needsTrial && !adapter.capabilities.trialWithMandate) continue;
    if (!gatewayConfigured(code)) continue;
    if (!isGatewayHealthy(code)) continue;
    out.push({ code, label: cfg?.displayName || GATEWAY_LABELS[code], isDefault: !!cfg?.isDefault, checkoutMode: adapter.capabilities.checkoutMode });
  }
  out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  if (out.length && !out.some((o) => o.isDefault)) out[0].isDefault = true;
  return out;
}

export type GatewayUnavailableReason = 'coming_soon' | 'currency' | 'disabled' | 'unhealthy';

export interface GatewayChoice extends GatewayOption {
  /** Can be picked right now for this currency. */
  available: boolean;
  /** No keys yet: shown greyed out with a "Coming soon" tag, and switches on by itself once the keys are added. */
  comingSoon: boolean;
  reason?: GatewayUnavailableReason;
}

/** Gateways shown at checkout that the buyer can see but not pick — Razorpay and PayPal are always listed; Cashfree only once it has keys. */
const ALWAYS_LISTED: GatewayCode[] = ['razorpay', 'paypal'];

/**
 * What the payment-provider picker shows: every gateway we sell through (Razorpay, PayPal, and
 * any other that is configured), each marked available or not and why. Order: Razorpay, PayPal, then the rest.
 */
export async function gatewayChoices(currency: BillingCurrency): Promise<GatewayChoice[]> {
  const configs = await PaymentGatewayConfig.find({}).lean();
  const byCode = new Map(configs.map((c) => [c.gateway, c]));
  const eligible = await eligibleGateways(currency);
  const out: GatewayChoice[] = [];
  for (const code of CHECKOUT_GATEWAYS) {
    const cfg = byCode.get(code);
    const configured = gatewayConfigured(code);
    if (!configured && !ALWAYS_LISTED.includes(code)) continue;
    const hit = eligible.find((e) => e.code === code);
    const base: GatewayOption = hit || {
      code, label: cfg?.displayName || GATEWAY_LABELS[code], isDefault: false, checkoutMode: getAdapter(code).capabilities.checkoutMode,
    };
    let reason: GatewayUnavailableReason | undefined;
    if (!hit) {
      if (!configured) reason = 'coming_soon';
      else if (cfg && cfg.enabled === false) reason = 'disabled';
      else if (!GATEWAY_CURRENCIES[code].includes(currency)) reason = 'currency';
      else reason = 'unhealthy';
    }
    out.push({ ...base, available: !!hit, comingSoon: reason === 'coming_soon', ...(reason ? { reason } : {}) });
  }
  const rank = (c: GatewayCode) => { const i = ALWAYS_LISTED.indexOf(c); return i === -1 ? ALWAYS_LISTED.length : i; };
  out.sort((a, b) => rank(a.code) - rank(b.code));
  return out;
}

export function allAdapters(): PaymentGatewayAdapter[] {
  return Object.values(ADAPTERS);
}
