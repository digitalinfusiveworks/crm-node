import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestedCurrencyFor, billingCurrencyFor, BillingError } from '../src/services/payments/billingSupport';

// India-based workspace -> INR, any other country -> USD. "Where it is based" is the
// country entered at registration (billing details > business country > signup phone).
const owner = (o: any) => o as any;

test('India (as entered in the business step) preselects INR', () => {
  assert.equal(suggestedCurrencyFor(owner({ business: { country: 'India' } })), 'INR');
  assert.equal(suggestedCurrencyFor(owner({ business: { country: ' india ' } })), 'INR');
  assert.equal(suggestedCurrencyFor(owner({ business: { country: 'IN' } })), 'INR');
});

test('every other country preselects USD', () => {
  for (const country of ['United States', 'United Kingdom', 'Germany', 'United Arab Emirates', 'Other']) {
    assert.equal(suggestedCurrencyFor(owner({ business: { country } })), 'USD', country);
  }
});

test('explicit billing details win over the business country', () => {
  assert.equal(suggestedCurrencyFor(owner({ business: { country: 'India' }, billingDetails: { country: 'Germany' } })), 'USD');
  assert.equal(suggestedCurrencyFor(owner({ business: { country: 'Germany' }, billingDetails: { country: 'India' } })), 'INR');
});

test('before the business step, the signup phone country decides', () => {
  assert.equal(suggestedCurrencyFor(owner({ phone: '+91 9876543210', phoneCountryIso: 'IN' })), 'INR');
  assert.equal(suggestedCurrencyFor(owner({ phone: '+1 4155550123', phoneCountryIso: 'US' })), 'USD');
  // older account with no stored ISO: derived from the dial code
  assert.equal(suggestedCurrencyFor(owner({ phone: '+91 9876543210' })), 'INR');
  assert.equal(suggestedCurrencyFor(owner({ phone: '+44 7911123456' })), 'USD');
});

test('no country information at all keeps the old INR default', () => {
  assert.equal(suggestedCurrencyFor(owner({})), 'INR');
});

test('billingCurrencyFor uses the suggestion when nothing was requested', () => {
  assert.equal(billingCurrencyFor(owner({ business: { country: 'Canada' } })), 'USD');
  assert.equal(billingCurrencyFor(owner({ business: { country: 'India' } })), 'INR');
});

test('an explicit choice still beats the suggestion until the currency is locked', () => {
  assert.equal(billingCurrencyFor(owner({ business: { country: 'India' } }), 'USD'), 'USD');
  assert.equal(billingCurrencyFor(owner({ business: { country: 'Canada' } }), 'inr'), 'INR');
});

test('a locked currency is never overridden by the suggestion', () => {
  const locked = owner({ business: { country: 'Canada' }, billingCurrency: 'INR' });
  assert.equal(billingCurrencyFor(locked), 'INR');
  assert.throws(() => billingCurrencyFor(locked, 'USD'), (e: any) => e instanceof BillingError && e.code === 'CURRENCY_LOCKED');
});
