/**
 * What an employee must fill in before self-onboarding can be submitted.
 * Kept separate (and free of database code) so the rule is easy to test and
 * the screen can show the same list.
 */

import { checkPostalCode } from '../utils/registrationValidation';

export interface OnboardingForm {
  personalDetails?: { dateOfBirth?: any; gender?: string; nationality?: string; maritalStatus?: string };
  contactDetails?:  { personalEmail?: string; alternatePhone?: string };
  address?:         { line1?: string; city?: string; state?: string; postalCode?: string; country?: string };
  emergencyContact?: { name?: string; relationship?: string; phone?: string };
}

const has = (v: any): boolean => (v instanceof Date ? !Number.isNaN(v.getTime()) : String(v ?? '').trim().length > 0);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Human-readable names of everything still missing or invalid, in screen order. Empty = ready. */
export function missingOnboardingFields(o: OnboardingForm): string[] {
  const missing: string[] = [];
  const need = (ok: boolean, label: string) => { if (!ok) missing.push(label); };

  need(has(o.personalDetails?.dateOfBirth), 'Date of birth');
  need(has(o.personalDetails?.gender), 'Gender');
  need(has(o.personalDetails?.nationality), 'Nationality');

  need(has(o.contactDetails?.personalEmail), 'Personal email');
  if (has(o.contactDetails?.personalEmail)) need(EMAIL.test(String(o.contactDetails?.personalEmail).trim()), 'A valid personal email');

  need(has(o.address?.line1), 'Address line 1');
  need(has(o.address?.city), 'City');
  need(has(o.address?.state), 'State');
  need(has(o.address?.postalCode), 'Postal code');
  // Postal codes differ by country (6 digits in India, ZIP / ZIP+4 in the US, letters in the UK and Canada).
  if (has(o.address?.postalCode)) need(checkPostalCode(String(o.address?.country ?? '').trim(), o.address?.postalCode).error === undefined, 'A valid postal code');
  need(has(o.address?.country), 'Country');

  need(has(o.emergencyContact?.name), 'Emergency contact name');
  need(has(o.emergencyContact?.relationship), 'Emergency contact relationship');
  need(has(o.emergencyContact?.phone), 'Emergency contact phone');
  return missing;
}

/** While onboarding is with HR (or finished) the employee can't change the form or replace documents. */
export const ONBOARDING_LOCKED_STATUSES = ['SUBMITTED_FOR_VERIFICATION', 'UNDER_REVIEW', 'RESUBMITTED', 'APPROVED'] as const;
export const isOnboardingLocked = (status: unknown): boolean => (ONBOARDING_LOCKED_STATUSES as readonly string[]).includes(String(status));

/** Statuses from which a reviewer may approve: the employee must actually have submitted. */
export const APPROVABLE_STATUSES = ['SUBMITTED_FOR_VERIFICATION', 'UNDER_REVIEW', 'RESUBMITTED'] as const;
