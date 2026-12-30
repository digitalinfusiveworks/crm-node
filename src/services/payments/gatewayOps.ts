/**
 * Gateway calls that stop billing for a subscription. Never called inside a
 * transaction — callers queue them as after-commit steps.
 */
import { getAdapter } from './gatewayRegistry';
import { resolveContext } from './credentials';
import type { ISubscription, ISubscriptionMandate } from '../../models/Subscription';

/** Revoke our mandate (engine 'ours'). Logged, never thrown. */
export async function revokeMandateQuietly(mandate: Pick<ISubscriptionMandate, 'gateway' | 'mandateId' | 'customerId' | 'status'> | null | undefined, why: string): Promise<void> {
  if (!mandate?.mandateId || mandate.status !== 'active' || mandate.gateway === 'manual') return;
  try {
    await getAdapter(mandate.gateway).revokeMandate(resolveContext(mandate.gateway), { mandateId: mandate.mandateId, customerId: mandate.customerId });
  } catch (err) {
    console.error(`[billing] could not revoke ${mandate.gateway} mandate ${mandate.mandateId} (${why})`, (err as Error).message);
  }
}

/** Cancel a gateway-run subscription (engine 'gateway'). Logged, never thrown. */
export async function cancelGatewaySubscriptionQuietly(sub: Pick<ISubscription, 'gateway' | 'gatewaySubscriptionId'>, why: string, atCycleEnd = false): Promise<string | undefined> {
  if (!sub.gatewaySubscriptionId || sub.gateway === 'manual') return undefined;
  try {
    const adapter = getAdapter(sub.gateway);
    const ns = await adapter.cancelSubscription(resolveContext(sub.gateway), sub.gatewaySubscriptionId, atCycleEnd && adapter.capabilities.cancelAtCycleEnd);
    return ns.rawStatus;
  } catch (err) {
    console.error(`[billing] could not cancel ${sub.gateway} subscription ${sub.gatewaySubscriptionId} (${why})`, (err as Error).message);
    return undefined;
  }
}

/** Stop whatever charges this subscription: our mandate and/or a gateway subscription. */
export async function stopBillingQuietly(sub: Pick<ISubscription, 'gateway' | 'gatewaySubscriptionId' | 'mandate'>, why: string): Promise<void> {
  await revokeMandateQuietly(sub.mandate, why);
  await cancelGatewaySubscriptionQuietly(sub, why);
}
