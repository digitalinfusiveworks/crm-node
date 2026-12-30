import crypto from 'crypto';
import {
  generateOtp, otpExpiryDate, hashOtp, otpMatches,
  OTP_EXPIRY_MINUTES, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_SECONDS, DEV_OTP,
} from '../../../src/utils/otp';

describe('utils/otp', () => {
  afterEach(() => { delete process.env.ALLOW_DEV_OTP; delete process.env.OTP_PEPPER; process.env.NODE_ENV = 'test'; });

  it('TC-UNIT-OTP-001 generates a 6-digit numeric code', () => {
    for (let i = 0; i < 500; i++) expect(generateOtp()).toMatch(/^\d{6}$/);
  });

  it('TC-UNIT-OTP-002 uses crypto.randomInt over [100000, 1000000)', () => {
    const spy = jest.spyOn(crypto, 'randomInt');
    generateOtp();
    expect(spy).toHaveBeenCalledWith(100000, 1000000);
    spy.mockRestore();
  });

  it('TC-UNIT-OTP-003 expiry is 10 minutes; policy constants', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-03-01T00:00:00Z'));
    expect(otpExpiryDate().toISOString()).toBe('2026-03-01T00:10:00.000Z');
    jest.useRealTimers();
    expect({ OTP_EXPIRY_MINUTES, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_SECONDS }).toEqual({
      OTP_EXPIRY_MINUTES: 10, OTP_MAX_ATTEMPTS: 5, OTP_RESEND_COOLDOWN_SECONDS: 60,
    });
  });

  it('TC-UNIT-OTP-004 ALLOW_DEV_OTP returns the fixed dev code — but never in production', () => {
    process.env.ALLOW_DEV_OTP = 'true';
    expect(generateOtp()).toBe(DEV_OTP);
    process.env.NODE_ENV = 'production';
    expect(generateOtp()).not.toBe(DEV_OTP);
  });

  it('TC-UNIT-OTP-005 codes are stored as an HMAC (not plain text), keyed by OTP_PEPPER or JWT_SECRET', () => {
    const h = hashOtp('123456');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain('123456');
    process.env.OTP_PEPPER = 'pepper-pepper-pepper';
    expect(hashOtp('123456')).not.toBe(h);
  });

  it('TC-UNIT-OTP-006 otpMatches accepts the right code (trimmed) against a hash or a legacy plain code', () => {
    const stored = hashOtp('654321');
    expect(otpMatches(stored, '654321')).toBe(true);
    expect(otpMatches(stored, ' 654321 ')).toBe(true);
    expect(otpMatches(stored, 654321)).toBe(true);
    expect(otpMatches('654321', '654321')).toBe(true); // pre-hash legacy value
  });

  it.each([
    ['wrong code', '000000'],
    ['undefined', undefined],
    ['null', null],
  ])('TC-UNIT-OTP-007 otpMatches rejects %s', (_l, submitted) => {
    expect(otpMatches(hashOtp('654321'), submitted as any)).toBe(false);
  });

  it('TC-UNIT-OTP-008 otpMatches rejects when nothing is stored', () => {
    expect(otpMatches(null, '123456')).toBe(false);
    expect(otpMatches('', '123456')).toBe(false);
  });
});
