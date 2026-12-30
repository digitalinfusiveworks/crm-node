/**
 * Validation for the employee's self-onboarding DRAFT (PATCH /api/onboarding/me).
 *
 * A draft is saved while the person is still typing, so this only refuses what can never be right:
 * wrong types, unknown keys, over-long values, control characters / markup, characters that don't belong in a
 * field (letters in a phone number), an impossible date of birth. Whether a value is COMPLETE and correct for
 * its country (a 6-digit PIN for India, a valid e-mail) is checked at submit by `missingOnboardingFields`.
 *
 * Pure (no database) so it is easy to test; the controller applies only what comes back in `value`.
 */
type Section = 'personalDetails' | 'contactDetails' | 'address' | 'emergencyContact';
interface Spec { label: string; max: number; re?: RegExp }

const CONTROL = /[\u0000-\u001F\u007F]/;
const MARKUP = /[<>]/;
const PLACE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}\s.,'’()\-/]*$/u;
const NAME = /^[\p{L}\p{M}][\p{L}\p{M}\s.'’\-]*$/u;
const PHONE = /^[0-9+\-() ]+$/;
const POSTAL_TYPING = /^[A-Za-z0-9][A-Za-z0-9 -]*$/;
const EMAIL_CHARS = /^[^\s<>]+$/;

/** The only keys a draft may set, per section. Anything else in the body is ignored. */
export const ONBOARDING_DRAFT_SPEC: Record<Section, Record<string, Spec>> = {
  personalDetails: {
    dateOfBirth:   { label: 'Date of birth', max: 40 },
    gender:        { label: 'Gender', max: 30 },
    maritalStatus: { label: 'Marital status', max: 30 },
    nationality:   { label: 'Nationality', max: 60, re: PLACE },
  },
  contactDetails: {
    personalEmail:  { label: 'Personal email', max: 254, re: EMAIL_CHARS },
    alternatePhone: { label: 'Alternate phone', max: 20, re: PHONE },
  },
  address: {
    line1:      { label: 'Address line 1', max: 200 },
    line2:      { label: 'Address line 2', max: 200 },
    country:    { label: 'Country', max: 80, re: PLACE },
    state:      { label: 'State', max: 80, re: PLACE },
    city:       { label: 'City', max: 80, re: PLACE },
    postalCode: { label: 'Postal code', max: 10, re: POSTAL_TYPING },
  },
  emergencyContact: {
    name:         { label: 'Emergency contact name', max: 80, re: NAME },
    relationship: { label: 'Emergency contact relationship', max: 40, re: NAME },
    phone:        { label: 'Emergency contact phone', max: 20, re: PHONE },
  },
};

export type OnboardingDraft = Partial<Record<Section, Record<string, string>>>;
export type DraftResult =
  | { value: OnboardingDraft; error?: undefined; field?: undefined }
  | { error: string; field: string; value?: undefined };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fail = (field: string, error: string): DraftResult => ({ field, error });

export function validateOnboardingDraft(body: unknown): DraftResult {
  const src = isObj(body) ? body : {};
  const value: OnboardingDraft = {};

  for (const section of Object.keys(ONBOARDING_DRAFT_SPEC) as Section[]) {
    const raw = src[section];
    if (raw === undefined || raw === null) continue;
    if (!isObj(raw)) return fail(section, `${section} must be an object`);

    const clean: Record<string, string> = {};
    for (const [key, spec] of Object.entries(ONBOARDING_DRAFT_SPEC[section])) {
      const v = raw[key];
      const field = `${section}.${key}`;
      if (v === undefined) continue;
      if (v === null) { clean[key] = ''; continue; }
      if (typeof v !== 'string') return fail(field, `${spec.label} must be text`);

      const text = v.replace(/\s+/g, ' ').trim();
      if (text === '') { clean[key] = ''; continue; }            // a cleared input really clears
      if (CONTROL.test(text) || MARKUP.test(text)) return fail(field, `${spec.label} contains characters that aren't allowed`);
      if (text.length > spec.max) return fail(field, `${spec.label} must be at most ${spec.max} characters`);
      if (spec.re && !spec.re.test(text)) return fail(field, `${spec.label} contains characters that aren't allowed`);

      if (key === 'dateOfBirth') {
        const t = Date.parse(text);
        if (!Number.isFinite(t) || t > Date.now() || new Date(t).getUTCFullYear() < 1900) {
          return fail(field, 'Date of birth must be a real date in the past');
        }
      }
      clean[key] = text;
    }
    value[section] = clean;
  }
  return { value };
}
