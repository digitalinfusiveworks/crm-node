/**
 * Resolves the keys an adapter call uses. Adapters NEVER read process.env —
 * this is the only place that knows where keys live.
 *
 * OWNER-PAYMENTS HOOK (not built): when workspace owners collect payments
 * from their own clients, `ownerType: 'workspace'` will load that
 * workspace's encrypted GatewayAccount here. Until then it throws, so nothing
 * can accidentally charge a client with KeywordsFly's own keys.
 */
import { GatewayCode, PaymentsMode, paymentsMode, productName } from '../../config/payments';
import { GatewayContext, GatewayCredentials } from './types';

export type OwnerType = 'platform' | 'workspace';

/** env name prefix per mode: live keys in RAZORPAY_KEY_ID, test keys may also sit in RAZORPAY_TEST_KEY_ID. */
function pick(name: string, mode: PaymentsMode): string | undefined {
  if (mode === 'test') return process.env[name.replace(/^([A-Z]+)_/, '$1_TEST_')] || process.env[name];
  return process.env[name];
}

function platformCredentials(gateway: GatewayCode, mode: PaymentsMode): GatewayCredentials {
  switch (gateway) {
    case 'razorpay':
      return {
        keyId: pick('RAZORPAY_KEY_ID', mode),
        keySecret: pick('RAZORPAY_KEY_SECRET', mode),
        webhookSecret: pick('RAZORPAY_WEBHOOK_SECRET', mode),
      };
    case 'cashfree':
      return {
        appId: pick('CASHFREE_APP_ID', mode),
        secretKey: pick('CASHFREE_SECRET_KEY', mode),
      };
    case 'paypal':
      return {
        clientId: pick('PAYPAL_CLIENT_ID', mode),
        clientSecret: pick('PAYPAL_CLIENT_SECRET', mode),
        webhookId: pick('PAYPAL_WEBHOOK_ID', mode),
      };
    default:
      return {};
  }
}

export class NotImplementedError extends Error {
  code = 'NOT_IMPLEMENTED';
}

export function resolveContext(
  gateway: GatewayCode,
  opts: { ownerType?: OwnerType; ownerId?: string; mode?: PaymentsMode } = {},
): GatewayContext {
  const mode = opts.mode || paymentsMode();
  if ((opts.ownerType || 'platform') === 'workspace') {
    throw new NotImplementedError('Workspace-owned gateway accounts are not built yet');
  }
  return { mode, credentials: platformCredentials(gateway, mode), brandName: productName() };
}
