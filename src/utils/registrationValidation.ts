/**
 * Server-side validation for the sign-up wizard (register → company → business). Pure functions, no DB,
 * so the rules are testable and the controllers just call them. Every function returns either
 * `{ value }` (cleaned: trimmed, normalised) or `{ error, field }` — the message is shown to the person
 * as-is, and `field` lets the form point at the right input.
 *
 * crm-front/src/utils/registrationValidation.js mirrors these rules for instant feedback in the browser;
 * the server is the one that counts. Keep the two in step (both have tests with the same cases).
 */
import { INDUSTRIES, COMPANY_SIZES, LEGAL_ENTITIES, BUSINESS_COUNTRIES } from '../config/registrationOptions';

export type Checked<T> = { value: T; error?: undefined; field?: undefined } | { error: string; field: string; value?: undefined };

const ok = <T>(value: T): Checked<T> => ({ value });
const bad = (field: string, error: string): Checked<never> => ({ field, error });

// Control characters and angle brackets have no place in a name or an address, and keeping them out
// means a value can never turn into markup wherever it is shown later (emails, PDFs, admin screens).
const CONTROL = /[\u0000-\u001F\u007F]/;
const MARKUP = /[<>]/;
const NAME_CHARS = /^[\p{L}\p{M}][\p{L}\p{M}\s.'’\-]*$/u;

function text(value: unknown, field: string, label: string): Checked<string> {
  if (value === undefined || value === null) return bad(field, `${label} is required`);
  if (typeof value !== 'string') return bad(field, `${label} must be text`);
  const v = value.replace(/\s+/g, ' ').trim();
  if (!v) return bad(field, `${label} is required`);
  if (CONTROL.test(value.replace(/[\t\n\r]/g, ' '))) return bad(field, `${label} contains characters that aren't allowed`);
  return ok(v);
}

export function checkName(value: unknown): Checked<string> {
  const t = text(value, 'name', 'Full name');
  if (t.error !== undefined) return t;
  if (t.value.length < 2 || t.value.length > 80) return bad('name', 'Full name must be 2 to 80 characters');
  if (!NAME_CHARS.test(t.value)) return bad('name', 'Full name can only contain letters, spaces and . \' -');
  return ok(t.value);
}

export function checkJobTitle(value: unknown): Checked<string> {
  const t = text(value, 'jobTitle', 'Job title');
  if (t.error !== undefined) return t;
  if (t.value.length < 2 || t.value.length > 80) return bad('jobTitle', 'Job title must be 2 to 80 characters');
  if (MARKUP.test(t.value) || !/\p{L}/u.test(t.value)) return bad('jobTitle', 'Enter a real job title, e.g. VP of Sales');
  return ok(t.value);
}

export function checkEmail(value: unknown): Checked<string> {
  if (value === undefined || value === null || value === '') return bad('email', 'Email is required');
  if (typeof value !== 'string') return bad('email', 'Email must be text');
  const v = value.trim().toLowerCase();
  if (!v) return bad('email', 'Email is required');
  if (v.length > 254) return bad('email', 'Email is too long');
  const [local, domain, ...rest] = v.split('@');
  const looksRight =
    rest.length === 0 && !!local && !!domain && local.length <= 64 &&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..') &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(domain);
  if (!looksRight) return bad('email', 'Enter a valid email address, e.g. jordan@acme.com');
  return ok(v);
}

/** 8+ characters with a letter and a number. At most 72 BYTES: bcrypt silently ignores anything past that. */
// Passwords that satisfy "letters + a number" yet are the first thing anyone tries (D-21).
const COMMON_PASSWORDS = new Set([
  'password1', 'password12', 'password123', 'password1234', 'password01', 'password!', 'password@123', 'password#1',
  'passw0rd', 'passw0rd1', 'passw0rd123', 'p@ssw0rd', 'p@ssword1', 'p@ssw0rd1', 'p@ssw0rd123', 'pa$$w0rd',
  'qwerty123', 'qwerty1234', 'qwerty12345', 'qwertyuiop1', 'qwerty@123', 'qwerty1', 'asdfghjkl1', 'asdf1234', 'zxcvbnm123',
  'abc12345', 'abcd1234', 'abcde12345', 'abc123456', 'abc@1234', 'a1b2c3d4', 'a1b2c3d4e5',
  'welcome1', 'welcome123', 'welcome@123', 'welcome12', 'letmein123', 'letmein1', 'admin123', 'admin1234', 'admin@123', 'administrator1',
  'iloveyou1', 'iloveyou123', 'monkey123', 'dragon123', 'football1', 'baseball1', 'master123', 'sunshine1', 'princess1',
  'changeme1', 'changeme123', 'default123',
  'india123', 'india@123', 'hello123', 'hello1234', 'hello@123', 'login123', 'guest123',
  'cubigent1', 'cubigent123', 'cubigent@123', 'keywordsfly1', 'keywordsfly123', 'crm12345', 'crm@12345',
  'a1234567', 'a12345678', 'aa123456', 'aaaa1111', '1q2w3e4r', '1q2w3e4r5t', '1qaz2wsx', 'q1w2e3r4', 'q1w2e3r4t5', 'zaq12wsx',
  'abcd@1234', 'abc@123456', 'pass1234', 'pass@1234', 'pass12345',
]);
// The bare words behind most weak passwords: "Password123!", "Welcome2026", "qwerty99" — all one word plus decoration.
const COMMON_WORDS = new Set([
  'password', 'passw0rd', 'qwerty', 'qwertyuiop', 'asdfghjkl', 'welcome', 'letmein', 'admin', 'administrator', 'iloveyou',
  'monkey', 'dragon', 'football', 'baseball', 'master', 'sunshine', 'princess', 'changeme', 'default', 'abc', 'abcd', 'abcdef',
  'cubigent', 'keywordsfly',
]);
const isCommonPassword = (value: string): boolean => {
  const lower = value.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return true;
  if (/^(.)\1+\d*$/.test(lower)) return true; // aaaaaaa1
  const word = lower.replace(/[^\p{L}]/gu, ''); // "Password123!" -> "password"
  return COMMON_WORDS.has(word) && lower.length <= 16;
};

export function checkPassword(value: unknown, field = 'password', label = 'Password'): Checked<string> {
  if (value === undefined || value === null || value === '') return bad(field, `${label} is required`);
  if (typeof value !== 'string') return bad(field, `${label} must be text`);
  if (value.length < 8) return bad(field, `${label} must be at least 8 characters`);
  if (Buffer.byteLength(value, 'utf8') > 72) return bad(field, `${label} is too long (72 characters at most)`);
  if (!/\p{L}/u.test(value) || !/\d/.test(value)) return bad(field, `${label} needs at least one letter and one number`);
  if (!value.trim()) return bad(field, `${label} can't be only spaces`);
  if (isCommonPassword(value)) return bad(field, `${label} is too common — choose something harder to guess`);
  return ok(value);
}

export function checkCompanyName(value: unknown): Checked<string> {
  const t = text(value, 'companyName', 'Company name');
  if (t.error !== undefined) return t;
  if (t.value.length < 2 || t.value.length > 120) return bad('companyName', 'Company name must be 2 to 120 characters');
  if (MARKUP.test(t.value) || !/[\p{L}\p{N}]/u.test(t.value)) return bad('companyName', 'Enter your company\'s real name');
  return ok(t.value);
}

/** Optional. "acme.com" is accepted and stored as "https://acme.com"; only http(s) addresses with a real host pass. */
export function checkWebsite(value: unknown): Checked<string> {
  if (value === undefined || value === null) return ok('');
  if (typeof value !== 'string') return bad('website', 'Website must be text');
  const raw = value.trim();
  if (!raw) return ok('');
  if (raw.length > 200 || /\s/.test(raw)) return bad('website', 'Enter a website address like https://acme.com');
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try { url = new URL(withScheme); } catch { return bad('website', 'Enter a website address like https://acme.com'); }
  const host = url.hostname;
  const realHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(host);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !realHost || url.username || url.password) {
    return bad('website', 'Enter a website address like https://acme.com');
  }
  return ok(url.href.replace(/\/$/, ''));
}

/**
 * A choice from a list. `keep` is what the account already has stored: the Profile page lets someone re-save
 * other fields while an older value (from before these lists existed) stays selected, so exactly that value is
 * accepted again — anything NEW must come from the list.
 */
function oneOf(value: unknown, list: readonly string[], field: string, ask: string, keep?: unknown): Checked<string> {
  if (value === undefined || value === null || value === '') return bad(field, ask);
  if (typeof value !== 'string' || !(list.includes(value) || (typeof keep === 'string' && keep !== '' && value === keep))) return bad(field, `${ask} from the list`);
  return ok(value);
}

export const checkIndustry = (value: unknown, keep?: unknown) => oneOf(value, INDUSTRIES, 'industry', 'Select your industry', keep);
export const checkCompanySize = (value: unknown, keep?: unknown) => oneOf(value, COMPANY_SIZES, 'size', 'Select your company size', keep);
export const checkLegalEntity = (value: unknown, keep?: unknown) => oneOf(value, LEGAL_ENTITIES, 'legalEntity', 'Select your legal entity type', keep);
export const checkBusinessCountry = (value: unknown, keep?: unknown) => oneOf(value, BUSINESS_COUNTRIES, 'country', 'Select your country', keep);

// Postal codes differ by country, so one "numbers only" rule is wrong for the UK, Canada and others.
const POSTAL: Record<string, { re: RegExp; hint: string }> = {
  India: { re: /^[1-9]\d{5}$/, hint: '6 digits, e.g. 201301' },
  'United States': { re: /^\d{5}(-\d{4})?$/, hint: '5 digits, e.g. 94107' },
  Canada: { re: /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d$/i, hint: 'like K1A 0B1' },
  'United Kingdom': { re: /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i, hint: 'like SW1A 1AA' },
};
const POSTAL_ANY = /^[A-Za-z0-9][A-Za-z0-9 -]{1,9}$/; // other countries: 2–10 letters, digits, spaces, hyphens

export function checkPostalCode(country: string, value: unknown): Checked<string> {
  if (value === undefined || value === null || value === '') return bad('zip', 'ZIP / Postal code is required');
  if (typeof value !== 'string') return bad('zip', 'ZIP / Postal code must be text');
  const v = value.trim().replace(/\s+/g, ' ');
  if (!v) return bad('zip', 'ZIP / Postal code is required');
  const rule = POSTAL[country];
  if (rule) {
    if (!rule.re.test(v)) return bad('zip', `That isn't a valid ${country} postal code (${rule.hint})`);
  } else if (!POSTAL_ANY.test(v)) {
    return bad('zip', 'ZIP / Postal code can only contain letters, numbers, spaces and hyphens (2 to 10 characters)');
  }
  return ok(country === 'Canada' || country === 'United Kingdom' ? v.toUpperCase() : v);
}

/** Optional free-text line (street, city, state, tax id): empty is fine, anything else is length- and charset-checked. */
function optionalLine(value: unknown, field: string, label: string, max: number, extra?: { re: RegExp; message: string }): Checked<string> {
  if (value === undefined || value === null) return ok('');
  if (typeof value !== 'string') return bad(field, `${label} must be text`);
  const v = value.replace(/\s+/g, ' ').trim();
  if (!v) return ok('');
  if (v.length > max) return bad(field, `${label} must be at most ${max} characters`);
  if (CONTROL.test(v) || MARKUP.test(v)) return bad(field, `${label} contains characters that aren't allowed`);
  if (extra && !extra.re.test(v)) return bad(field, extra.message);
  return ok(v);
}
const PLACE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}\s.,'’()\-/]*$/u;

export const checkStreet = (v: unknown) => optionalLine(v, 'address', 'Street address', 200);
export const checkCity = (v: unknown) => optionalLine(v, 'city', 'City', 80, { re: PLACE, message: 'City can only contain letters, numbers, spaces and . , \' ( ) - /' });
export const checkState = (v: unknown) => optionalLine(v, 'state', 'State / Region', 80, { re: PLACE, message: 'State / Region can only contain letters, numbers, spaces and . , \' ( ) - /' });
export const checkTaxId = (v: unknown) => optionalLine(v, 'taxId', 'Tax ID', 30, { re: /^[A-Za-z0-9][A-Za-z0-9 ./-]{3,}$/, message: 'Tax ID must be 4 to 30 letters, numbers, spaces, . / or -' });

// ── whole-step checks (what the controllers call) ───────────────────────────────

/** Step 1 — first failing field wins. */
export function validateAccount(body: Record<string, unknown>) {
  const name = checkName(body.name); if (name.error !== undefined) return name;
  const jobTitle = checkJobTitle(body.jobTitle); if (jobTitle.error !== undefined) return jobTitle;
  const email = checkEmail(body.email); if (email.error !== undefined) return email;
  const password = checkPassword(body.password); if (password.error !== undefined) return password;
  if (body.acceptedTerms !== true) return bad('acceptedTerms', 'Please accept the Terms of Service and Privacy Policy');
  return ok({ name: name.value, jobTitle: jobTitle.value, email: email.value, password: password.value });
}

/** Step 3 */
export function validateCompany(body: Record<string, unknown>, stored: { industry?: unknown; size?: unknown } = {}) {
  const companyName = checkCompanyName(body.companyName); if (companyName.error !== undefined) return companyName;
  const industry = checkIndustry(body.industry, stored.industry); if (industry.error !== undefined) return industry;
  const size = checkCompanySize(body.size, stored.size); if (size.error !== undefined) return size;
  const website = checkWebsite(body.website); if (website.error !== undefined) return website;
  return ok({ name: companyName.value, website: website.value, industry: industry.value, size: size.value });
}

/** Step 5 */
export function validateBusiness(body: Record<string, unknown>, stored: { legalEntity?: unknown; country?: unknown } = {}) {
  const legalEntity = checkLegalEntity(body.legalEntity, stored.legalEntity); if (legalEntity.error !== undefined) return legalEntity;
  const country = checkBusinessCountry(body.country, stored.country); if (country.error !== undefined) return country;
  const zip = checkPostalCode(country.value, body.zip); if (zip.error !== undefined) return zip;
  const address = checkStreet(body.address); if (address.error !== undefined) return address;
  const city = checkCity(body.city); if (city.error !== undefined) return city;
  const state = checkState(body.state); if (state.error !== undefined) return state;
  const taxId = checkTaxId(body.taxId); if (taxId.error !== undefined) return taxId;
  return ok({
    legalEntity: legalEntity.value, country: country.value, zip: zip.value,
    address: address.value, city: city.value, state: state.value, taxId: taxId.value,
  });
}
