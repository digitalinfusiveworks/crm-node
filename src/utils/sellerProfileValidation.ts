/**
 * Validation for KeywordsFly's own company details (SuperAdmin → Invoice settings). These values are printed
 * on every tax invoice and DRIVE the tax: invoices compare the seller's state code with the buyer's to choose
 * CGST+SGST (same state) or IGST (different state), so a state code like "Haryana" would silently turn every
 * sale into IGST. Empty fields are allowed (the profile can be saved half-finished; invoices simply stay on hold
 * until the required ones are filled), but anything that IS filled in must be right.
 *
 * crm-admin/src/utils/invoiceSettings.js mirrors these rules for instant feedback; the server is the one that counts.
 */

import { STATE_NAMES, codeForName } from './gstStates';

export interface SellerValues {
  legalName?: string; tradeName?: string; gstin?: string; pan?: string; cin?: string;
  address?: string; city?: string; state?: string; stateCode?: string; postalCode?: string; country?: string;
  sacCode?: string; lutArn?: string; lutFy?: string; invoicePrefix?: string; creditNotePrefix?: string;
  signatoryName?: string; supportEmail?: string; supportPhone?: string;
}

export interface SellerProblem { field: string; message: string }

// GST state / UT codes live in utils/gstStates.ts (shared with buyer billing details — F08).
const STATE_CODE = /^(0[1-9]|[12]\d|3[0-8]|97|99)$/;
const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN = /^[A-Z]{5}\d{4}[A-Z]$/;
const MARKUP = /[<>]/;

const norm = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** Cleans what can be cleaned (case, spacing, "6" → "06") and returns the first thing that is wrong, if any. */
export function checkSellerProfile(p: SellerValues): { values: SellerValues; problem?: SellerProblem } {
  const v: SellerValues = { ...p };
  for (const k of Object.keys(v) as Array<keyof SellerValues>) v[k] = norm(v[k]);
  v.gstin = (v.gstin || '').toUpperCase().replace(/\s/g, '');
  v.pan = (v.pan || '').toUpperCase().replace(/\s/g, '');
  v.cin = (v.cin || '').toUpperCase().replace(/\s/g, '');
  if (v.stateCode && /^\d$/.test(v.stateCode)) v.stateCode = `0${v.stateCode}`;
  const fail = (field: string, message: string) => ({ values: v, problem: { field, message } });

  for (const [field, label, max] of [['legalName', 'Legal name', 120], ['tradeName', 'Trade name', 120], ['signatoryName', 'Authorised signatory', 80], ['address', 'Address', 200], ['city', 'City', 80], ['state', 'State', 80]] as const) {
    const value = v[field] || '';
    if (value.length > max) return fail(field, `${label} must be at most ${max} characters`);
    if (MARKUP.test(value)) return fail(field, `${label} contains characters that aren't allowed`);
    if (value && (field === 'legalName' || field === 'signatoryName') && value.length < 2) return fail(field, `${label} is too short`);
  }

  if (v.pan && !PAN.test(v.pan)) return fail('pan', 'PAN must be 10 characters like AAAAA0000A (5 letters, 4 digits, 1 letter)');
  if (v.gstin && !GSTIN.test(v.gstin)) return fail('gstin', 'GSTIN must be 15 characters like 09AAAAA0000A1Z5');
  if (v.gstin && v.pan && v.gstin.slice(2, 12) !== v.pan) return fail('gstin', `A GSTIN contains the PAN: characters 3–12 of the GSTIN (${v.gstin.slice(2, 12)}) must equal the PAN (${v.pan})`);
  if (v.cin && !/^[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}$/.test(v.cin)) return fail('cin', 'CIN must be 21 characters like U12345MH2020PTC123456');

  if (v.stateCode) {
    if (!STATE_CODE.test(v.stateCode)) {
      const hint = codeForName(v.stateCode);
      return fail('stateCode', hint
        ? `State code is the 2-digit GST code, not the name — for ${STATE_NAMES[hint]} it is ${hint}`
        : 'State code must be the 2-digit GST state code, e.g. 06 for Haryana or 09 for Uttar Pradesh');
    }
    if (v.gstin && v.gstin.slice(0, 2) !== v.stateCode) return fail('stateCode', `State code ${v.stateCode} doesn't match the GSTIN, which starts with ${v.gstin.slice(0, 2)}`);
  }
  if (v.state && v.stateCode && (v.country || 'India').toLowerCase() === 'india') {
    const expected = STATE_NAMES[v.stateCode];
    const named = codeForName(v.state);
    if (named && named !== v.stateCode) return fail('state', `${v.state} has GST state code ${named}, but the state code says ${v.stateCode}${expected ? ` (${expected})` : ''}`);
  }
  if (v.gstin && !v.stateCode) v.stateCode = v.gstin.slice(0, 2); // the GSTIN already says it

  if (v.postalCode && (v.country || 'India').toLowerCase() === 'india' && !/^[1-9]\d{5}$/.test(v.postalCode)) return fail('postalCode', 'PIN code must be 6 digits, e.g. 135001');
  if (v.sacCode && !/^\d{4,8}$/.test(v.sacCode)) return fail('sacCode', 'SAC code must be 4 to 8 digits');
  if (v.lutFy && !/^\d{4}-\d{2}$/.test(v.lutFy)) return fail('lutFy', 'LUT financial year must look like 2026-27');
  if (v.lutArn && (v.lutArn.length < 4 || v.lutArn.length > 40 || MARKUP.test(v.lutArn))) return fail('lutArn', 'LUT ARN looks wrong (4 to 40 characters)');
  for (const [field, label] of [['invoicePrefix', 'Invoice number prefix'], ['creditNotePrefix', 'Credit note prefix']] as const) {
    const value = v[field] || '';
    if (value.length > 6) return fail(field, `${label} must be at most 6 characters (GST invoice numbers are limited to 16)`);
    if (value && !/^[A-Za-z0-9-]+$/.test(value)) return fail(field, `${label} can only contain letters, numbers and -`);
  }
  if (v.supportEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.supportEmail)) return fail('supportEmail', 'Support email doesn\'t look right');
  if (v.supportPhone && !/^\+?[\d][\d\s-]{6,17}$/.test(v.supportPhone)) return fail('supportPhone', 'Support phone can only contain digits, spaces, - and a leading +');
  return { values: v };
}
