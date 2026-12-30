import { findCountry } from '../../config/countryCodes';
import { validatePhone } from '../../utils/phone';
import { LIMITS } from '../../config/marketing';

/**
 * WhatsApp consent and eligibility — pure rules (handover §7.4, §10).
 *
 * The principle, in one line: a contact being IN Cubigent is never consent. A
 * recipient is eligible only if there is a recorded opt-in whose scope covers the
 * message, no later opt-out, a valid number, and the frequency cap allows it.
 * Everything else is excluded and COUNTED by reason, so the person scheduling the
 * campaign sees exactly why the audience shrank.
 */

// ── Phone identity ──────────────────────────────────────────────────────────
/** Digits-with-country-code (no +). The key WhatsApp itself uses, and our dedupe key. */
export function phoneKeyFromParts(countryIso: unknown, nationalNumber: unknown): string | null {
  const v = validatePhone(countryIso, nationalNumber);
  if (!v.valid) return null;
  const c = findCountry(String(countryIso).toUpperCase());
  if (!c) return null;
  return `${String(c.dial).replace(/\D/g, '')}${nationalNumber}`;
}

/** For a number already written in international form ("+91 98765 43210", "0091…"). E.164 allows 8–15 digits. */
export function phoneKeyFromInternational(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let digits = trimmed.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  else return null; // no country code → we will not guess one
  digits = digits.replace(/\D/g, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

export const maskPhone = (key: string): string => (key.length <= 4 ? '••••' : `${'•'.repeat(Math.max(0, key.length - 4))}${key.slice(-4)}`);

// ── Opt-out keywords ────────────────────────────────────────────────────────
const STOP = new Set(['stop', 'stopall', 'stop all', 'unsubscribe', 'unsub', 'cancel', 'end', 'quit', 'opt out', 'optout', 'opt-out']);
/** Exact match only: "please don't stop the service" must NOT unsubscribe anyone. */
export const isStopKeyword = (text: unknown): boolean =>
  typeof text === 'string' && STOP.has(text.trim().toLowerCase().replace(/[.!]+$/, ''));

// ── Eligibility ─────────────────────────────────────────────────────────────
export type ExclusionReason = 'invalid_number' | 'no_consent' | 'opted_out' | 'scope_mismatch' | 'frequency_cap' | 'duplicate';

export interface ConsentLike { status: 'opted_in' | 'opted_out' | 'unknown'; scope: 'marketing' | 'utility' | 'all'; source?: string; capturedAt?: Date | null; policyVersion?: string }

export type TemplateCategory = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION' | 'UNKNOWN';

export interface EligibilityContext {
  category: TemplateCategory;
  frequencyCapEnabled: boolean;
  maxPromotional: number;
  windowDays: number;
  /** phoneKey → number of marketing sends already made within the window. */
  recentPromotions: Map<string, number>;
}

export function evaluateRecipient(phoneKey: string | null | undefined, consent: ConsentLike | null | undefined, ctx: EligibilityContext): { eligible: true } | { eligible: false; reason: ExclusionReason } {
  if (!phoneKey || !/^[1-9]\d{7,14}$/.test(phoneKey)) return { eligible: false, reason: 'invalid_number' };
  if (!consent || consent.status === 'unknown') return { eligible: false, reason: 'no_consent' };
  if (consent.status === 'opted_out') return { eligible: false, reason: 'opted_out' };
  // opted_in from here on
  if (ctx.category === 'MARKETING') {
    if (consent.scope !== 'marketing' && consent.scope !== 'all') return { eligible: false, reason: 'scope_mismatch' };
    if (ctx.frequencyCapEnabled && (ctx.recentPromotions.get(phoneKey) ?? 0) >= ctx.maxPromotional) return { eligible: false, reason: 'frequency_cap' };
  }
  return { eligible: true };
}

export interface AudienceRow { contactId?: string | null; phoneKey: string | null; consent: ConsentLike | null }

export interface AudienceEvaluation {
  eligible: Array<{ contactId: string | null; phoneKey: string; consent: ConsentLike }>;
  excluded: Record<ExclusionReason, number>;
  audience: number;
}

/** Evaluate a whole audience: dedupe by phone first (a number can belong to two contacts), then apply the rules. */
export function evaluateAudience(rows: AudienceRow[], ctx: EligibilityContext): AudienceEvaluation {
  const excluded: Record<ExclusionReason, number> = { invalid_number: 0, no_consent: 0, opted_out: 0, scope_mismatch: 0, frequency_cap: 0, duplicate: 0 };
  const seen = new Set<string>();
  const eligible: AudienceEvaluation['eligible'] = [];
  for (const row of rows) {
    if (row.phoneKey) {
      if (seen.has(row.phoneKey)) { excluded.duplicate++; continue; }
      seen.add(row.phoneKey);
    }
    const r = evaluateRecipient(row.phoneKey, row.consent, ctx);
    if (r.eligible) eligible.push({ contactId: row.contactId ?? null, phoneKey: row.phoneKey as string, consent: row.consent as ConsentLike });
    else excluded[r.reason]++;
  }
  return { eligible, excluded, audience: rows.length };
}

// ── Conversation window ─────────────────────────────────────────────────────
/** Free-form WhatsApp replies are allowed only within 24 h of the customer's last message. Otherwise: an approved template. */
export function sessionWindow(lastInboundAt: Date | null | undefined, now: Date = new Date()): { open: boolean; closesAt: Date | null } {
  if (!lastInboundAt) return { open: false, closesAt: null };
  const closesAt = new Date(lastInboundAt.getTime() + LIMITS.WA_SESSION_WINDOW_MS);
  return { open: closesAt.getTime() > now.getTime(), closesAt };
}

// ── Template variables ──────────────────────────────────────────────────────
export interface VariableBinding { name: string; type: 'static' | 'contactField'; value: string }
export interface ContactFields { name?: string; email?: string | null; phoneKey?: string | null; [k: string]: any }

/**
 * Resolve a template's placeholders for one contact. Returns the missing ones too,
 * because WhatsApp rejects a template send with an empty parameter — better to
 * skip that recipient up front than to burn a send on a certain failure.
 */
export function resolveVariables(bindings: VariableBinding[], contact: ContactFields): { values: Record<string, string>; missing: string[] } {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const b of bindings) {
    let v = '';
    if (b.type === 'static') v = b.value;
    else if (b.value === 'firstName') v = String(contact.name ?? '').trim().split(/\s+/)[0] ?? '';
    else if (b.value === 'name') v = String(contact.name ?? '').trim();
    else if (b.value.startsWith('custom.')) v = String(contact.customFields?.[b.value.slice(7)] ?? '');
    else v = String(contact[b.value] ?? '');
    v = v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 1000);
    if (!v) missing.push(b.name); else values[b.name] = v;
  }
  return { values, missing };
}

/** Which {{n}} placeholders does a template use, per component? */
export function templateVariables(components: any[]): Array<{ component: string; index: number }> {
  const out: Array<{ component: string; index: number }> = [];
  for (const c of Array.isArray(components) ? components : []) {
    const text: string = typeof c?.text === 'string' ? c.text : '';
    const seen = new Set<number>();
    for (const m of text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) {
      const n = Number(m[1]);
      if (!seen.has(n)) { seen.add(n); out.push({ component: String(c.type || 'BODY').toUpperCase(), index: n }); }
    }
  }
  return out;
}

// ── Changing consent ────────────────────────────────────────────────────────
export type ConsentSource = 'form' | 'import' | 'inbound_message' | 'manual' | 'crm' | 'stop_keyword';

/**
 * Once someone has opted OUT, only an explicit, evidenced new opt-in can reverse it. A bulk
 * import, a CRM sync or a chat message must never quietly turn a refusal back into consent —
 * that is how a customer who said STOP gets messaged again.
 */
export function consentChangeAllowed(current: 'opted_in' | 'opted_out' | 'unknown' | null, next: 'opted_in' | 'opted_out' | 'unknown', source: ConsentSource, evidenceRef?: string | null): { allowed: true } | { allowed: false; reason: string } {
  if (next === 'opted_out') return { allowed: true }; // a refusal is always honoured, from any source
  if (current === 'opted_out' && next === 'opted_in') {
    const explicit = (source === 'form' || source === 'manual') && !!evidenceRef && evidenceRef.trim().length >= 5;
    return explicit ? { allowed: true } : { allowed: false, reason: 'This number opted out. Only a new, explicit opt-in with evidence (a form submission or a recorded manual confirmation) can reverse that.' };
  }
  if (next === 'unknown' && current === 'opted_out') return { allowed: false, reason: 'An opt-out cannot be cleared.' };
  if (next === 'opted_in' && !evidenceRef && source !== 'form') return { allowed: false, reason: 'An opt-in must record where the consent came from (evidence).' };
  return { allowed: true };
}
