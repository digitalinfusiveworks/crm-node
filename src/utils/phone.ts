import { COUNTRY_CODES, CountryCode, findCountry } from '../config/countryCodes';

export interface PhoneValidationResult {
  valid: boolean;
  message?: string;
  /** Combined "+dial number" string to store, only set when valid. */
  formatted?: string;
}

// Validates a phone number against the selected country's expected national
// number length, mirroring the same rules enforced client-side in
// frontend/src/components/PhoneInput.jsx — this is the server-side backstop
// for requests that don't go through the app UI (API clients, scripts).
export function validatePhone(countryIso: unknown, phone: unknown, opts: { strict?: boolean } = {}): PhoneValidationResult {
  if (typeof countryIso !== 'string' || !countryIso) {
    return { valid: false, message: 'countryIso is required' };
  }

  const country = findCountry(countryIso.toUpperCase());
  if (!country) {
    return { valid: false, message: `Unknown countryIso: ${countryIso}` };
  }

  if (typeof phone !== 'string' || !phone) {
    return { valid: false, message: 'phone is required' };
  }

  if (!/^\d+$/.test(phone)) {
    return { valid: false, message: 'phone must contain digits only (no spaces, dashes, or the country code)' };
  }

  const [min, max] = country.len;
  if (phone.length < min || phone.length > max) {
    const expected = min === max ? `exactly ${min} digits` : `${min}-${max} digits`;
    return { valid: false, message: `Phone number must be ${expected} for ${country.country}` };
  }

  // Account phones (sign-up, profile) must look like a real number, not just have the right length (D-20).
  if (opts.strict) {
    const fake = looksFake(country, phone);
    if (fake) return { valid: false, message: fake };
  }

  return { valid: true, formatted: `${country.dial} ${phone}` };
}

const FAKE_MESSAGE = 'Enter a real phone number';

/** Placeholder-looking numbers (0000000000, 1234567890, 9876543210) and a few well-known numbering-plan rules. */
function looksFake(country: CountryCode, phone: string): string | null {
  if (/^(\d)\1+$/.test(phone)) return FAKE_MESSAGE; // every digit the same
  const d = [...phone].map(Number);
  const step = (a: number, b: number) => (b - a + 10) % 10;
  if (phone.length >= 6 && (d.slice(1).every((x, i) => step(d[i], x) === 1) || d.slice(1).every((x, i) => step(d[i], x) === 9))) return FAKE_MESSAGE; // 1234567890 / 9876543210
  if (country.iso === 'IN' && !/^[6-9]/.test(phone)) return 'Indian mobile numbers start with 6, 7, 8 or 9';
  if (country.dial === '+1' && phone.length === 10 && (/^[01]/.test(phone) || /^\d{3}[01]/.test(phone))) return FAKE_MESSAGE; // NANP: area code and exchange start with 2-9
  return null;
}

export interface ParsedPhone {
  /** ISO code of the country the number belongs to, or null when it can't be told. */
  countryIso: string | null;
  /** National number — digits only, no dial code. */
  national: string;
}

// A few countries share one dial code. When we have to guess (accounts created before
// `phoneCountryIso` was stored), these are the defaults — the same dial code is stored
// either way, so a wrong guess is only ever the flag shown, never the saved number.
const SHARED_DIAL_DEFAULT: Record<string, string> = { '+1': 'US', '+7': 'RU' };

const dialDigits = (c: CountryCode) => c.dial.replace(/\D/g, '');
const fits = (c: CountryCode, n: string) => n.length >= c.len[0] && n.length <= c.len[1];

/**
 * Splits a stored phone ("+91 9876543210", as written by validatePhone) back into the
 * country + national number the PhoneInput needs. `preferredIso` is the country saved
 * alongside the number; it wins whenever the number really belongs to it.
 * Never throws: legacy or oddly formatted values come back with countryIso null and
 * whatever digits they contain, so the Profile page can still show them.
 */
export function parseStoredPhone(stored: unknown, preferredIso?: unknown): ParsedPhone {
  if (typeof stored !== 'string' || !stored.trim()) return { countryIso: null, national: '' };
  const text = stored.trim();
  const allDigits = text.replace(/\D/g, '');

  const preferred = typeof preferredIso === 'string' && preferredIso
    ? COUNTRY_CODES.find((c) => c.iso === preferredIso.toUpperCase())
    : undefined;

  // 1) Canonical shape written by validatePhone(): "+<dial> <digits>".
  const m = /^(\+\d{1,4})\s+(\d+)$/.exec(text);
  if (m) {
    const [, dial, national] = m;
    const sameDial = COUNTRY_CODES.filter((c) => c.dial === dial);
    if (sameDial.length) {
      const pick =
        (preferred && preferred.dial === dial && preferred) ||
        sameDial.find((c) => c.iso === SHARED_DIAL_DEFAULT[dial]) ||
        sameDial[0];
      return { countryIso: pick.iso, national };
    }
  }

  // 2) Anything else ("+919876543210", "919876543210"): match a dial code by prefix,
  //    longest first, accepting it only when the remainder is a plausible length.
  const tryCountry = (c: CountryCode): ParsedPhone | null => {
    const d = dialDigits(c);
    if (!allDigits.startsWith(d)) return null;
    const rest = allDigits.slice(d.length);
    return fits(c, rest) ? { countryIso: c.iso, national: rest } : null;
  };
  if (preferred) {
    const r = tryCountry(preferred);
    if (r) return r;
  }
  const byDialLength = [...COUNTRY_CODES].sort((a, b) => dialDigits(b).length - dialDigits(a).length);
  for (const c of byDialLength) {
    const r = tryCountry(c);
    if (r) return r;
  }

  return { countryIso: preferred ? preferred.iso : null, national: allDigits };
}
