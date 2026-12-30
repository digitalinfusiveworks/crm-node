import test from 'node:test';
import assert from 'node:assert/strict';
import { missingOnboardingFields, APPROVABLE_STATUSES } from '../src/services/onboardingRules';

const complete = () => ({
  personalDetails: { dateOfBirth: new Date('1995-04-02'), gender: 'Female', nationality: 'Indian', maritalStatus: '' },
  contactDetails: { personalEmail: 'asha@example.com', alternatePhone: '' },
  address: { line1: '12 MG Road', city: 'Pune', state: 'MH', postalCode: '411001', country: 'India' },
  emergencyContact: { name: 'Ravi', relationship: 'Brother', phone: '9876543210' },
});

test('a fully filled form has nothing missing; marital status and alternate phone are optional', () => {
  assert.deepEqual(missingOnboardingFields(complete()), []);
});

test('an untouched (blank) onboarding lists every required field', () => {
  const m = missingOnboardingFields({});
  for (const label of ['Date of birth', 'Gender', 'Nationality', 'Personal email', 'Address line 1', 'City', 'State',
    'Postal code', 'Country', 'Emergency contact name', 'Emergency contact relationship', 'Emergency contact phone']) {
    assert.ok(m.includes(label), label);
  }
});

test('whitespace-only values count as missing', () => {
  const f: any = complete();
  f.address.city = '   ';
  assert.deepEqual(missingOnboardingFields(f), ['City']);
});

test('an invalid personal email is reported', () => {
  const f: any = complete();
  f.contactDetails.personalEmail = 'not-an-email';
  assert.deepEqual(missingOnboardingFields(f), ['A valid personal email']);
});

test('an invalid date of birth counts as missing', () => {
  const f: any = complete();
  f.personalDetails.dateOfBirth = new Date('nope');
  assert.deepEqual(missingOnboardingFields(f), ['Date of birth']);
});

test('only something submitted can be approved - never a draft, correction request or rejection', () => {
  assert.deepEqual([...APPROVABLE_STATUSES], ['SUBMITTED_FOR_VERIFICATION', 'UNDER_REVIEW', 'RESUBMITTED']);
  for (const s of ['ONBOARDING_IN_PROGRESS', 'CORRECTION_REQUIRED', 'REJECTED', 'APPROVED']) {
    assert.equal((APPROVABLE_STATUSES as readonly string[]).includes(s), false, s);
  }
});
