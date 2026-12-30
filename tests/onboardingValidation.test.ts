import test from 'node:test';
import assert from 'node:assert/strict';
import { validateOnboardingDraft } from '../src/utils/onboardingValidation';
import { missingOnboardingFields, isOnboardingLocked } from '../src/services/onboardingRules';

const val = (body: unknown) => validateOnboardingDraft(body);

test('a partial draft is accepted and cleaned (trimmed, whitespace collapsed); a cleared input clears', () => {
  const r: any = val({ address: { line1: '  12   MG  Road ', city: 'Muradnagar', line2: '' }, personalDetails: { gender: 'Male' } });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.value.address, { line1: '12 MG Road', city: 'Muradnagar', line2: '' });
  assert.deepEqual(r.value.personalDetails, { gender: 'Male' });
  assert.equal(r.value.contactDetails, undefined);
});

test('unknown keys are dropped, so nothing outside the form can be written', () => {
  const r: any = val({ address: { city: 'Pune', _id: 'x', isAdmin: true, $set: { a: 1 } } });
  assert.deepEqual(r.value.address, { city: 'Pune' });
});

test('wrong types are refused with the field name', () => {
  assert.deepEqual(val({ address: { city: { $ne: '' } } }), { field: 'address.city', error: 'City must be text' });
  assert.deepEqual(val({ address: { postalCode: 201206 } }), { field: 'address.postalCode', error: 'Postal code must be text' });
  assert.equal((val({ address: 'India' }) as any).field, 'address');
  assert.equal((val({ emergencyContact: ['a'] }) as any).field, 'emergencyContact');
});

test('too-long values are refused', () => {
  const r: any = val({ address: { line1: 'x'.repeat(201) } });
  assert.equal(r.field, 'address.line1');
  assert.match(r.error, /at most 200/);
  assert.match((val({ address: { city: 'a'.repeat(81) } }) as any).error, /at most 80/);
});

test('markup and control characters are refused everywhere', () => {
  assert.match((val({ address: { line1: '<script>alert(1)</script>' } }) as any).error, /aren't allowed/);
  assert.match((val({ emergencyContact: { name: 'Ravi\u0000' } }) as any).error, /aren't allowed/);
});

test('phones allow digits and + - ( ) space only; names allow letters', () => {
  assert.equal(val({ emergencyContact: { phone: '+91 98765-43210' } }).error, undefined);
  assert.equal((val({ emergencyContact: { phone: '98765abc' } }) as any).field, 'emergencyContact.phone');
  assert.equal((val({ emergencyContact: { name: 'Ravi 123' } }) as any).field, 'emergencyContact.name');
  assert.equal(val({ emergencyContact: { name: "D'Souza-Rao Jr." } }).error, undefined);
});

test('postal code: only the characters a postal code can have, up to 10 (format per country is checked at submit)', () => {
  assert.equal(val({ address: { postalCode: '2012' } }).error, undefined); // half-typed is fine in a draft
  assert.equal(val({ address: { postalCode: 'SW1A 1AA' } }).error, undefined);
  assert.equal((val({ address: { postalCode: '20-12!' } }) as any).field, 'address.postalCode');
  assert.equal((val({ address: { postalCode: '12345678901' } }) as any).field, 'address.postalCode');
});

test('date of birth must be a real date in the past', () => {
  assert.equal(val({ personalDetails: { dateOfBirth: '2005-08-29' } }).error, undefined);
  assert.equal((val({ personalDetails: { dateOfBirth: '2999-01-01' } }) as any).field, 'personalDetails.dateOfBirth');
  assert.equal((val({ personalDetails: { dateOfBirth: '1850-01-01' } }) as any).field, 'personalDetails.dateOfBirth');
  assert.equal((val({ personalDetails: { dateOfBirth: 'soon' } }) as any).field, 'personalDetails.dateOfBirth');
});

test('a missing / non-object body is an empty (valid) draft', () => {
  assert.deepEqual(val(undefined), { value: {} });
  assert.deepEqual(val('x'), { value: {} });
});

// ── submit-time completeness: postal format per country ──
const form = (postalCode: string, country = 'India') => ({
  personalDetails: { dateOfBirth: new Date('1995-04-02'), gender: 'Female', nationality: 'Indian' },
  contactDetails: { personalEmail: 'asha@example.com' },
  address: { line1: '12 MG Road', city: 'Pune', state: 'Maharashtra', postalCode, country },
  emergencyContact: { name: 'Ravi', relationship: 'Brother', phone: '9876543210' },
});

test('submit: an Indian PIN must be 6 digits', () => {
  assert.deepEqual(missingOnboardingFields(form('411001')), []);
  assert.deepEqual(missingOnboardingFields(form('4110')), ['A valid postal code']);
  assert.deepEqual(missingOnboardingFields(form('041001')), ['A valid postal code']); // can't start with 0
});

test('submit: other countries follow their own format', () => {
  assert.deepEqual(missingOnboardingFields(form('94107', 'United States')), []);
  assert.deepEqual(missingOnboardingFields(form('SW1A 1AA', 'United Kingdom')), []);
  assert.deepEqual(missingOnboardingFields(form('9410', 'United States')), ['A valid postal code']);
  assert.deepEqual(missingOnboardingFields(form('75008', 'France')), []); // no special rule: 2–10 letters/digits
});

test('locked statuses include RESUBMITTED (the screen locks it too)', () => {
  for (const s of ['SUBMITTED_FOR_VERIFICATION', 'UNDER_REVIEW', 'RESUBMITTED', 'APPROVED']) assert.equal(isOnboardingLocked(s), true, s);
  for (const s of ['ONBOARDING_IN_PROGRESS', 'CORRECTION_REQUIRED', 'REJECTED']) assert.equal(isOnboardingLocked(s), false, s);
});
