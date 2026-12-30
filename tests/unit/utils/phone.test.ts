import { validatePhone } from '../../../src/utils/phone';
import { COUNTRY_CODES, findCountry } from '../../../src/config/countryCodes';

describe('utils/phone — validatePhone', () => {
  it('TC-UNIT-PHONE-001 accepts a valid Indian mobile and formats it with the dial code', () => {
    expect(validatePhone('IN', '9876543210')).toEqual({ valid: true, formatted: '+91 9876543210' });
  });

  it('TC-UNIT-PHONE-002 country ISO is case-insensitive', () => {
    expect(validatePhone('in', '9876543210').valid).toBe(true);
  });

  it('TC-UNIT-PHONE-003 accepts variable-length ranges (Germany 10–11 digits)', () => {
    expect(validatePhone('DE', '1234567890').valid).toBe(true);
    expect(validatePhone('DE', '12345678901').valid).toBe(true);
    expect(validatePhone('DE', '123456789').message).toBe('Phone number must be 10-11 digits for Germany');
  });

  it.each([
    [undefined, '9876543210', 'countryIso is required'],
    ['', '9876543210', 'countryIso is required'],
    [91, '9876543210', 'countryIso is required'],
    ['XX', '9876543210', 'Unknown countryIso: XX'],
    ['IN', undefined, 'phone is required'],
    ['IN', '', 'phone is required'],
    ['IN', '98765 43210', 'phone must contain digits only (no spaces, dashes, or the country code)'],
    ['IN', '+919876543210', 'phone must contain digits only (no spaces, dashes, or the country code)'],
    ['IN', '987654321', 'Phone number must be exactly 10 digits for India'],
    ['IN', '98765432101', 'Phone number must be exactly 10 digits for India'],
  ])('TC-UNIT-PHONE-004 rejects (%p, %p) → "%s"', (iso, phone, message) => {
    expect(validatePhone(iso, phone)).toEqual({ valid: false, message });
  });
});

describe('config/countryCodes', () => {
  it('TC-UNIT-PHONE-005 every entry has a unique ISO, a +dial code and a sane length range', () => {
    const isos = COUNTRY_CODES.map((c) => c.iso);
    expect(new Set(isos).size).toBe(isos.length);
    for (const c of COUNTRY_CODES) {
      expect(c.iso).toMatch(/^[A-Z]{2}$/);
      expect(c.dial).toMatch(/^\+\d{1,4}$/);
      expect(c.len[0]).toBeGreaterThan(0);
      expect(c.len[0]).toBeLessThanOrEqual(c.len[1]);
    }
  });

  it('TC-UNIT-PHONE-006 findCountry is an exact ISO lookup', () => {
    expect(findCountry('IN')?.country).toBe('India');
    expect(findCountry('in')).toBeUndefined();
  });
});
