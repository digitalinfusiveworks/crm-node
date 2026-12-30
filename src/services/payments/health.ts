/**
 * In-memory circuit breaker per gateway: BREAKER.errors server-side failures
 * inside BREAKER.windowMs hide the gateway from checkout for
 * BREAKER.cooldownMs. Per process — good enough for one API instance; with
 * several instances each one trips on its own.
 */
import { BREAKER, GatewayCode } from '../../config/payments';

const errors = new Map<GatewayCode, number[]>();
const trippedUntil = new Map<GatewayCode, number>();

export function recordGatewayError(gateway: GatewayCode, now = Date.now()): void {
  const list = (errors.get(gateway) || []).filter((t) => now - t < BREAKER.windowMs);
  list.push(now);
  errors.set(gateway, list);
  if (list.length >= BREAKER.errors) {
    trippedUntil.set(gateway, now + BREAKER.cooldownMs);
    errors.set(gateway, []);
    console.warn(`[payments] ${gateway} marked unhealthy for ${BREAKER.cooldownMs / 60000} min`);
  }
}

export function recordGatewaySuccess(gateway: GatewayCode): void {
  errors.set(gateway, []);
}

export function isGatewayHealthy(gateway: GatewayCode, now = Date.now()): boolean {
  const until = trippedUntil.get(gateway);
  if (!until) return true;
  if (now >= until) { trippedUntil.delete(gateway); return true; }
  return false;
}

export function gatewayHealthSnapshot(): Record<string, { healthy: boolean; until?: string; recentErrors: number }> {
  const out: Record<string, { healthy: boolean; until?: string; recentErrors: number }> = {};
  for (const g of ['razorpay', 'cashfree', 'paypal', 'manual'] as GatewayCode[]) {
    const until = trippedUntil.get(g);
    out[g] = { healthy: isGatewayHealthy(g), until: until ? new Date(until).toISOString() : undefined, recentErrors: (errors.get(g) || []).length };
  }
  return out;
}

export function resetGatewayHealth(gateway?: GatewayCode): void {
  if (gateway) { trippedUntil.delete(gateway); errors.delete(gateway); }
  else { trippedUntil.clear(); errors.clear(); }
}
