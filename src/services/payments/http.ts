import crypto from 'crypto';
import { GatewayCode } from '../../config/payments';
import { GatewayError } from './types';
import { recordGatewayError, recordGatewaySuccess } from './health';

/** Small JSON fetch wrapper shared by the adapters (no gateway SDKs — keeps the dependency list short). */
export async function gatewayFetch<T = any>(
  gateway: GatewayCode,
  url: string,
  init: { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; headers?: Record<string, string>; body?: unknown; form?: Record<string, string>; timeoutMs?: number },
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(init.headers || {}) };
  let body: string | undefined;
  if (init.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(init.form).toString();
  } else if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(init.body);
  }

  let res: Response;
  try {
    res = await fetch(url, { method: init.method, headers, body, signal: AbortSignal.timeout(init.timeoutMs ?? 15_000) });
  } catch (err) {
    recordGatewayError(gateway);
    throw new GatewayError(gateway, `${gateway} is not reachable: ${(err as Error).message}`, 503, 'GATEWAY_UNREACHABLE');
  }

  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }

  if (!res.ok) {
    if (res.status >= 500 || res.status === 429) recordGatewayError(gateway);
    const msg =
      json?.error?.description ||            // Razorpay
      json?.message ||                       // Cashfree / PayPal
      json?.error_description ||             // PayPal OAuth
      json?.details?.[0]?.description ||     // PayPal validation
      `${gateway} ${init.method} ${url.replace(/\?.*$/, '')} failed with ${res.status}`;
    throw new GatewayError(gateway, msg, res.status, json?.error?.code || json?.code || json?.name);
  }
  recordGatewaySuccess(gateway);
  return json as T;
}

export function hmacHex(secret: string, data: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

export function hmacBase64(secret: string, data: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(data).digest('base64');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export const fromUnix = (s?: number | null): Date | undefined => (s ? new Date(s * 1000) : undefined);
export const toUnix = (d: Date): number => Math.floor(d.getTime() / 1000);

export function toMajorString(minor: number): string {
  return (Math.round(minor) / 100).toFixed(2);
}

export function fromMajor(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : undefined;
}

export function parseDate(v: unknown): Date | undefined {
  if (!v) return undefined;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? undefined : d;
}
