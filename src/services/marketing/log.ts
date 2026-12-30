/**
 * Structured logging for the Marketing module (handover §6/§14: monitoring and alerting). One JSON object per line, always
 * with `service: "marketing"` and an `event` name, so a log pipeline can filter and alert on events — "publish.dead_letter",
 * "webhook.dead_letter", "whatsapp.campaign_auto_paused" — instead of grepping prose. Callers pass IDs and codes, never
 * message bodies, tokens or phone numbers; redactSecrets is applied to every string value as a second line of defence.
 */
import { redactSecrets } from './tokenCrypto';

export type LogLevel = 'info' | 'warn' | 'error';

export function formatLog(level: LogLevel, event: string, fields: Record<string, unknown> = {}, now: Date = new Date()): string {
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) safe[k] = typeof v === 'string' ? redactSecrets(v).slice(0, 500) : v;
  return JSON.stringify({ ts: now.toISOString(), level, service: 'marketing', event, ...safe });
}

export function logEvent(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  if (process.env.NODE_ENV === 'test' && !process.env.TEST_LOGS) return;
  const line = formatLog(level, event, fields);
  if (level === 'error') console.error(line); else if (level === 'warn') console.warn(line); else console.log(line);
}
