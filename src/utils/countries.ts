/**
 * Billing countries as ISO 3166-1 alpha-2 codes (F07). Backed by the same list the sign-up wizard offers
 * (config/countryCodes.ts), so the billing dropdown, the wizard and the tax rule agree. Mirrored in
 * crm-front `src/utils/countries.js`.
 */
import { COUNTRY_CODES } from '../config/countryCodes';

const clean = (s: string) => s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

/** Other names people give a country, by ISO code (only used when the code is in the list). */
const ALIASES: Record<string, string[]> = {
  IN: ['bharat', 'republic of india', 'ind', 'hindustan'],
  US: ['usa', 'u s a', 'u s', 'united states of america', 'america'],
  GB: ['uk', 'u k', 'great britain', 'britain', 'england', 'scotland', 'wales', 'northern ireland'],
  AE: ['uae', 'u a e', 'emirates'],
  KR: ['south korea', 'republic of korea', 'korea republic of'],
  RU: ['russian federation'],
  CZ: ['czech republic', 'czechia'],
  NL: ['holland', 'the netherlands'],
  TR: ['turkiye'],
  VN: ['viet nam'],
};

const BY_CODE = new Map(COUNTRY_CODES.map((c) => [c.iso, c.country]));
const BY_NAME = new Map<string, string>();
for (const c of COUNTRY_CODES) BY_NAME.set(clean(c.country), c.iso);
for (const [iso, list] of Object.entries(ALIASES)) if (BY_CODE.has(iso)) for (const a of list) BY_NAME.set(clean(a), iso);

export interface CountryRef { code: string; name: string }

/** Every country a billing address can use, for dropdowns. */
export const BILLING_COUNTRIES: CountryRef[] = COUNTRY_CODES.map((c) => ({ code: c.iso, name: c.country }));

/** An ISO code, a country name or a common alias → the country, or null if it isn't one we know (typos included). */
export function normaliseCountry(input: unknown): CountryRef | null {
  if (typeof input !== 'string') return null;
  const t = input.trim();
  if (!t) return null;
  const byCode = BY_CODE.get(t.toUpperCase());
  if (byCode && t.length === 2) return { code: t.toUpperCase(), name: byCode };
  const iso = BY_NAME.get(clean(t));
  return iso ? { code: iso, name: BY_CODE.get(iso)! } : null;
}

export function countryName(code: string | null | undefined): string | undefined {
  return code ? BY_CODE.get(String(code).toUpperCase()) : undefined;
}
