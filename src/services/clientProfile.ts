/**
 * Client profile helpers — pure functions, no DB access.
 *
 * A Client carries the same profile cards as a Lead and a Deal (address,
 * WhatsApp, communication preferences, social profiles, sectioned custom
 * fields). This module is the single place that
 *   1. validates / sanitises those fields for POST + PUT /api/clients, and
 *   2. maps a Won deal (+ the lead it came from) onto a client, which is what
 *      "Convert to client" opens the Add-client drawer with.
 */
import { validatePhone } from '../utils/phone';
import { CLIENT_CARD_SECTIONS, ClientCardSection } from '../models/Client';

const CONTACT_METHODS = ['Phone', 'Email', 'WhatsApp', 'SMS'] as const;
const MAX_CUSTOM_FIELDS = 50;

const isObj = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const trimStr = (v: unknown): string | undefined =>
  typeof v === 'string' ? v.trim() : undefined;

/** Keeps only known string keys; '' is kept so a cleared input really clears. */
function pickStrings(src: unknown, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObj(src)) return out;
  for (const k of keys) {
    const v = trimStr(src[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function sanitizeAddress(src: unknown) {
  return pickStrings(src, ['line1', 'city', 'state', 'postalCode', 'country']);
}

export function sanitizeSocialMedia(src: unknown) {
  return pickStrings(src, ['instagram', 'linkedin', 'facebook', 'youtube']);
}

/**
 * "— None —" in the form submits preferredContactMethod as '' and a Mongoose
 * enum rejects '' — so it becomes undefined (same fix as Leads / Deals).
 */
export function sanitizeCommPrefs(src: unknown) {
  if (!isObj(src)) return {};
  const method = trimStr(src.preferredContactMethod);
  return {
    preferredContactMethod: (CONTACT_METHODS as readonly string[]).includes(method as string) ? method : undefined,
    bestTimeToContact: trimStr(src.bestTimeToContact),
    emailOptIn:    !!src.emailOptIn,
    smsOptIn:      !!src.smsOptIn,
    whatsappOptIn: !!src.whatsappOptIn,
  };
}

export function sanitizeCustomFields(src: unknown) {
  if (!Array.isArray(src)) return [];
  const out: { key: string; label: string; value: string; section: ClientCardSection }[] = [];
  for (const raw of src.slice(0, MAX_CUSTOM_FIELDS)) {
    if (!isObj(raw)) continue;
    const label = trimStr(raw.label) ?? '';
    const value = trimStr(raw.value) ?? '';
    if (!label && !value) continue; // an empty row the user never filled in
    out.push({
      key: trimStr(raw.key) || `cf_${out.length}_${Date.now()}`,
      label,
      value,
      section: (CLIENT_CARD_SECTIONS as string[]).includes(raw.section) ? raw.section : 'social',
    });
  }
  return out;
}

export interface ClientProfileResult {
  ok: boolean;
  message?: string;
  /** Only the keys the request actually contained — safe to Object.assign onto a client. */
  profile: Record<string, any>;
}

/**
 * Validates + sanitises the lead/deal-style profile fields of a client request body.
 * Only keys present in the body are returned, so PUT never wipes fields a caller
 * didn't send. A key that is present but cleared comes back as `undefined`.
 */
export function parseClientProfile(body: any): ClientProfileResult {
  const profile: Record<string, any> = {};
  if (!isObj(body)) return { ok: true, profile };

  if (body.contactWhatsapp !== undefined) {
    if (body.contactWhatsapp) {
      const check = validatePhone(body.contactWhatsappCountryIso, body.contactWhatsapp);
      if (!check.valid) return { ok: false, message: `WhatsApp: ${check.message}`, profile };
      profile.contactWhatsapp = body.contactWhatsapp;
      profile.contactWhatsappCountryIso = String(body.contactWhatsappCountryIso).toUpperCase();
    } else {
      // Cleared — drop the country too so a blank number never leaves a stale ISO behind.
      profile.contactWhatsapp = undefined;
      profile.contactWhatsappCountryIso = undefined;
    }
  }

  if (body.address     !== undefined) profile.address     = sanitizeAddress(body.address);
  if (body.commPrefs   !== undefined) profile.commPrefs   = sanitizeCommPrefs(body.commPrefs);
  if (body.socialMedia !== undefined) profile.socialMedia = sanitizeSocialMedia(body.socialMedia);
  if (body.customFields !== undefined) profile.customFields = sanitizeCustomFields(body.customFields);

  for (const k of ['preferredLanguage', 'department', 'source'] as const) {
    if (body[k] !== undefined) profile[k] = trimStr(body[k]) || undefined;
  }

  return { ok: true, profile };
}

/**
 * Maps a Won deal (and the lead it was converted from, when there is one) onto
 * the client shape the Add-client form uses. Only the deal's own copy of each
 * field is used — the deal already inherited everything from its lead — except
 * three things a deal never stored: the contact's job title, tags and lead source.
 */
export function buildClientPrefillFromDeal(deal: any, lead?: any) {
  const phone = deal.contactPhone || undefined;
  const whatsapp = deal.contactWhatsapp || undefined;
  return {
    companyName: deal.company || '',

    contactName:        deal.contactName || undefined,
    contactDesignation: lead?.title || undefined,
    contactEmail:       deal.contactEmail || undefined,
    contactPhone:       phone,
    contactCountryIso:  phone ? deal.contactCountryIso : undefined,
    contactWhatsapp:           whatsapp,
    contactWhatsappCountryIso: whatsapp ? deal.contactWhatsappCountryIso : undefined,

    website:  deal.companyWebsite || undefined,
    industry: deal.industry || undefined,
    department: deal.department || undefined,
    preferredLanguage: deal.preferredLanguage || undefined,

    address:     sanitizeAddress(deal.address),
    commPrefs:   sanitizeCommPrefs(deal.commPrefs),
    socialMedia: sanitizeSocialMedia(deal.socialMedia),
    customFields: sanitizeCustomFields(deal.customFields),

    tags:   Array.isArray(lead?.tags) ? lead.tags : [],
    source: lead?.source || undefined,
    notes:  deal.notes || undefined,

    sourceDealId: deal._id,
    sourceLeadId: deal.fromLeadId || null,
  };
}
