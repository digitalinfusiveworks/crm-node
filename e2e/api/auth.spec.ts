import { test, expect } from '../support/fixtures';
import { registerPayload, companyPayload, businessPayload } from '../../tests/helpers/data';
import { readOtp } from '../support/db';

test.describe('Auth & onboarding', () => {
  test('TC-AUTH-E2E-001 @smoke sign up → verify OTP → onboarding → login → /me', async ({ anon }) => {
    const p = registerPayload();
    const reg = await anon.post('/api/auth/register', p);
    expect(reg.status()).toBe(201);

    // Unverified users cannot log in yet
    expect((await anon.post('/api/auth/login', { email: p.email, password: p.password })).status()).toBe(403);

    const verify = await anon.post('/api/auth/verify-otp', { email: p.email, otp: await readOtp(p.email) });
    expect(verify.status()).toBe(200);
    const { token } = await verify.json();
    const me = anon.as(token);

    expect((await me.post('/api/auth/profile/company', companyPayload())).status()).toBe(200);
    const done = await me.post('/api/auth/profile/business', businessPayload());
    expect((await done.json()).user.onboardingComplete).toBe(true);

    const login = await anon.post('/api/auth/login', { email: p.email, password: p.password });
    expect(login.status()).toBe(200);
    const profile = await anon.as((await login.json()).token).get('/api/auth/me');
    expect(await profile.json()).toMatchObject({ user: { email: p.email, accountType: 'owner', onboardingComplete: true, currency: 'INR' } });
  });

  test('TC-AUTH-E2E-002 @regression wrong password and unknown email look identical', async ({ anon, owner }) => {
    const wrong = await anon.post('/api/auth/login', { email: owner.email, password: 'Nope#12345' });
    const unknown = await anon.post('/api/auth/login', { email: 'nobody@e2e.test', password: 'Nope#12345' });
    expect(wrong.status()).toBe(401);
    expect(unknown.status()).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  test('TC-AUTH-E2E-003 @regression forgot → reset → login with new password', async ({ anon, owner }) => {
    expect((await anon.post('/api/auth/forgot-password', { email: owner.email })).status()).toBe(200);
    const otp = await readOtp(owner.email);
    expect((await anon.post('/api/auth/reset-password', { email: owner.email, otp, newPassword: 'Reset#Pass2026' })).status()).toBe(200);
    expect((await anon.post('/api/auth/login', { email: owner.email, password: 'Reset#Pass2026' })).status()).toBe(200);
  });

  test('TC-AUTH-E2E-004 @regression workspace settings round-trip', async ({ owner }) => {
    expect((await owner.api.put('/api/auth/settings/currency', { currency: 'USD' })).status()).toBe(200);
    expect((await owner.api.put('/api/auth/settings/currency', { currency: 'XYZ' })).status()).toBe(400);
    const me = await (await owner.api.get('/api/auth/me')).json();
    expect(me.user.currency).toBe('USD');
  });
});
