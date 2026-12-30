import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLeadPhones } from '../src/utils/formLeadPhones';

// Form submission → Lead number mapping: a plain phone field must land in Lead.phone,
// and Lead.whatsapp is filled only by a field that is labelled WhatsApp.

test('a plain phone field goes to phone, not whatsapp', () => {
  const fields = [
    { id: 'f1', type: 'text', label: 'Name' },
    { id: 'f2', type: 'phone', label: 'Phone' },
  ];
  const data = { f1: 'Asha', f2: '9876543210', f2__countryIso: 'IN' };
  assert.deepEqual(extractLeadPhones(fields, data), {
    phone: '9876543210', countryIso: 'IN', whatsapp: undefined, whatsappCountryIso: undefined,
  });
});

test('a phone-type field labelled WhatsApp goes to whatsapp only', () => {
  const fields = [{ id: 'w', type: 'phone', label: 'WhatsApp number' }];
  const data = { w: '9876543210', w__countryIso: 'IN' };
  const r = extractLeadPhones(fields, data);
  assert.equal(r.phone, undefined);
  assert.equal(r.countryIso, undefined);
  assert.equal(r.whatsapp, '9876543210');
  assert.equal(r.whatsappCountryIso, 'IN');
});

test('form with both fields fills both slots independently', () => {
  const fields = [
    { id: 'p', type: 'phone', label: 'Mobile' },
    { id: 'w', type: 'phone', label: 'Whats App' },
  ];
  const data = { p: '9000000001', p__countryIso: 'IN', w: '4155550123', w__countryIso: 'US' };
  assert.deepEqual(extractLeadPhones(fields, data), {
    phone: '9000000001', countryIso: 'IN', whatsapp: '4155550123', whatsappCountryIso: 'US',
  });
});

test('whatsapp field listed before the phone field does not steal it', () => {
  const fields = [
    { id: 'w', type: 'phone', label: 'WhatsApp' },
    { id: 'p', type: 'phone', label: 'Phone' },
  ];
  const data = { w: '1111111111', w__countryIso: 'IN', p: '2222222222', p__countryIso: 'IN' };
  const r = extractLeadPhones(fields, data);
  assert.equal(r.phone, '2222222222');
  assert.equal(r.whatsapp, '1111111111');
});

test('a text field labelled "Phone number" is used as phone with no country', () => {
  const fields = [{ id: 't', type: 'text', label: 'Phone number' }];
  const r = extractLeadPhones(fields, { t: ' 9876543210 ' });
  assert.equal(r.phone, '9876543210');
  assert.equal(r.countryIso, undefined);
  assert.equal(r.whatsapp, undefined);
});

test('an email field is never treated as a phone, and empty answers produce nothing', () => {
  const fields = [
    { id: 'e', type: 'email', label: 'Contact email' },
    { id: 'p', type: 'phone', label: 'Phone' },
  ];
  const r = extractLeadPhones(fields, { e: 'a@b.com', p: '', p__countryIso: 'IN' });
  assert.deepEqual(r, { phone: undefined, countryIso: undefined, whatsapp: undefined, whatsappCountryIso: undefined });
});

test('missing fields / data are handled', () => {
  assert.deepEqual(extractLeadPhones(undefined, undefined), {
    phone: undefined, countryIso: undefined, whatsapp: undefined, whatsappCountryIso: undefined,
  });
});
