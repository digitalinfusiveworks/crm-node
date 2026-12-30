/**
 * Auth module — signup → OTP verification → onboarding → login → profile,
 * password reset & change, workspace settings.
 */
import bcrypt from 'bcryptjs';
import User from '../../src/models/User';
import TeamMember from '../../src/models/TeamMember';
import LeaveType from '../../src/models/LeaveType';
import AccountManager from '../../src/models/AccountManager';
import EmailOutbox from '../../src/models/EmailOutbox';
import { api, as } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { registerPayload, companyPayload, businessPayload, DEFAULT_PASSWORD } from '../helpers/data';
import { lastOtpFor, outbox, sendWelcomeEmail } from '../mocks/emailService';

async function registerAndVerify(overrides: Record<string, any> = {}) {
  const payload = registerPayload(overrides);
  await api().post('/api/auth/register').send(payload).expect(201);
  const otp = lastOtpFor(payload.email, 'verify-email')!;
  const res = await api().post('/api/auth/verify-otp').send({ email: payload.email, otp }).expect(200);
  return { payload, token: res.body.token as string };
}

describe('Auth — registration (POST /api/auth/register)', () => {
  it('TC-AUTH-001 @smoke registers an owner, hashes the password and emails a verify OTP', async () => {
    const payload = registerPayload();
    const res = await api().post('/api/auth/register').send(payload);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ message: 'Account created. Check your email for the verification code.', userId: expect.any(String) });

    const user = await User.findById(res.body.userId).select('+password');
    expect(user).toMatchObject({ email: payload.email, isVerified: false, onboardingComplete: false, phone: `+91 ${payload.phone}`, currency: 'INR' });
    expect(user!.password).not.toBe(payload.password);
    expect(await bcrypt.compare(payload.password, user!.password)).toBe(true);
    expect(user!.otp?.purpose).toBe('verify-email');
    expect(lastOtpFor(payload.email, 'verify-email')).toMatch(/^\d{6}$/);
  });

  it('TC-AUTH-002 auto-creates the workspace "Earned Leave" type on signup', async () => {
    const res = await api().post('/api/auth/register').send(registerPayload()).expect(201);
    expect(await LeaveType.countDocuments({ workspaceId: res.body.userId, name: 'Earned Leave' })).toBe(1);
  });

  it('TC-AUTH-003 auto-assigns an active account manager when one exists', async () => {
    const createdBy = new (require('mongoose').Types.ObjectId)();
    const mgr = await AccountManager.create({ name: 'Priya AM', description: 'Your go-to person', status: 'active', createdBy });
    await AccountManager.create({ name: 'Inactive', description: 'x', status: 'inactive', createdBy });
    const res = await api().post('/api/auth/register').send(registerPayload()).expect(201);
    const user = await User.findById(res.body.userId);
    expect(String(user!.accountManagerId)).toBe(String(mgr._id));
  });

  it.each([
    ['name', { name: undefined }, 'Full name is required'],
    ['jobTitle', { jobTitle: undefined }, 'Job title is required'],
    ['email', { email: undefined }, 'Email is required'],
    ['password', { password: undefined }, 'Password is required'],
  ])('TC-AUTH-004 rejects a missing %s with 400 and names the field', async (field, override, message) => {
    const res = await api().post('/api/auth/register').send(registerPayload(override));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
    expect(res.body.field).toBe(field);
  });

  it.each([
    [{ countryIso: undefined }, 'countryIso is required'],
    [{ countryIso: 'ZZ' }, 'Unknown countryIso: ZZ'],
    [{ phone: '12345' }, 'Phone number must be exactly 10 digits for India'],
    [{ phone: '98765-43210' }, 'phone must contain digits only (no spaces, dashes, or the country code)'],
  ])('TC-AUTH-005 validates the phone number server-side (%j)', async (override, message) => {
    const res = await api().post('/api/auth/register').send(registerPayload(override));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-AUTH-006 rejects a duplicate email with 409', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload).expect(201);
    const res = await api().post('/api/auth/register').send({ ...payload, name: 'Someone Else' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('An account with this email already exists');
  });

  it('TC-AUTH-006b @regression two sign-ups with the same email at the same moment: one account, the other gets 409', async () => {
    const payload = registerPayload();
    const both = await Promise.all([1, 2].map(() => api().post('/api/auth/register').send(payload)));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await User.countDocuments({ email: payload.email })).toBe(1);
  });

  it('TC-AUTH-007 rejects a password shorter than 8 characters with a 400 that names the field', async () => {
    const res = await api().post('/api/auth/register').send(registerPayload({ password: 'short' }));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Password must be at least 8 characters', field: 'password' });
    expect(await User.countDocuments()).toBe(0);
  });

  it('TC-AUTH-008 stores the email lower-cased and trimmed', async () => {
    const payload = registerPayload();
    const res = await api().post('/api/auth/register').send({ ...payload, email: `  ${payload.email.toUpperCase()} ` }).expect(201);
    expect((await User.findById(res.body.userId))!.email).toBe(payload.email);
  });
});

describe('Auth — email verification (POST /api/auth/verify-otp)', () => {
  it('TC-AUTH-010 @smoke verifies with the emailed OTP, returns a JWT and sends the welcome email', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload).expect(201);
    const otp = lastOtpFor(payload.email)!;

    const res = await api().post('/api/auth/verify-otp').send({ email: payload.email, otp });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      message: 'Email verified successfully',
      token: expect.any(String),
      user: { email: payload.email, isVerified: true, onboardingComplete: false, accountManager: null },
    });
    expect(outbox.some((m) => m.kind === 'welcome' && m.to === payload.email)).toBe(true);
    expect((await User.findOne({ email: payload.email }))!.otp?.code ?? null).toBeNull();
  });

  it('queues the account manager introduction only after the welcome email succeeds', async () => {
    const createdBy = new (require('mongoose').Types.ObjectId)();
    await AccountManager.create({ name: 'Priya AM', email: 'manager@example.com', description: 'Your contact', status: 'active', createdBy });
    const payload = registerPayload();
    const registration = await api().post('/api/auth/register').send(payload).expect(201);
    const filter = { workspaceId: registration.body.userId, emailType: 'platform.accountManagerAssigned' };
    expect(await EmailOutbox.countDocuments(filter)).toBe(0);
    const otp = lastOtpFor(payload.email)!;

    let releaseWelcome!: (value: boolean) => void;
    let welcomeStarted!: () => void;
    const started = new Promise<void>(resolve => { welcomeStarted = resolve; });
    sendWelcomeEmail.mockImplementationOnce(async () => {
      welcomeStarted();
      return new Promise<boolean>(resolve => { releaseWelcome = resolve; });
    });
    const verification = api().post('/api/auth/verify-otp').send({ email: payload.email, otp }).then(result => result);
    await started;
    try {
      expect(await EmailOutbox.countDocuments(filter)).toBe(0);
    } finally {
      releaseWelcome(true);
    }
    expect((await verification).status).toBe(200);
    const mail = await EmailOutbox.findOne(filter).lean();
    expect(mail).toMatchObject({
      subject: 'Meet Your Dedicated Cubigent Account Manager', status: 'queued',
      toEmail: payload.email, replyTo: 'manager@example.com', creditStatus: 'free',
    });
    expect(mail?.html).toContain('Priya AM is your dedicated account manager.');
    expect(mail?.html).toContain('https://cubigent.com/demo');
    expect(mail?.html).toContain('Best regards,<br>The Cubigent Team');
  });

  it('completes verification without the introduction if the welcome send fails', async () => {
    const createdBy = new (require('mongoose').Types.ObjectId)();
    await AccountManager.create({ name: 'Priya AM', description: 'Your contact', status: 'active', createdBy });
    sendWelcomeEmail.mockResolvedValueOnce(false);
    const { payload } = await registerAndVerify();
    expect(await EmailOutbox.countDocuments({ toEmail: payload.email, emailType: 'platform.accountManagerAssigned' })).toBe(0);
  });

  it('TC-AUTH-011 an OTP is single-use', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload);
    const otp = lastOtpFor(payload.email)!;
    await api().post('/api/auth/verify-otp').send({ email: payload.email, otp }).expect(200);
    const again = await api().post('/api/auth/verify-otp').send({ email: payload.email, otp });
    expect(again.status).toBe(400);
  });

  it('TC-AUTH-012 rejects a wrong OTP', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload);
    const res = await api().post('/api/auth/verify-otp').send({ email: payload.email, otp: '000000' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/^Invalid or expired verification code/);
  });

  it('TC-AUTH-013 rejects an expired OTP', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload);
    await User.updateOne({ email: payload.email }, { 'otp.expiresAt': new Date(Date.now() - 1000) });
    const res = await api().post('/api/auth/verify-otp').send({ email: payload.email, otp: lastOtpFor(payload.email) });
    expect(res.status).toBe(400);
  });

  it('TC-AUTH-014 a reset-password OTP cannot be replayed to verify an email', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload);
    await User.updateOne({ email: payload.email }, { 'otp.purpose': 'reset-password' });
    const res = await api().post('/api/auth/verify-otp').send({ email: payload.email, otp: lastOtpFor(payload.email) });
    expect(res.status).toBe(400);
  });

  it('TC-AUTH-015 400 when fields are missing; an unknown email gets the same 400 as a wrong code (no enumeration)', async () => {
    expect((await api().post('/api/auth/verify-otp').send({ email: 'x@y.z' })).status).toBe(400);
    const unknown = await api().post('/api/auth/verify-otp').send({ email: 'nobody@example.test', otp: '123456' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toMatch(/^Invalid or expired verification code/);
  });

  it('TC-AUTH-016 an OTP dies after 5 wrong attempts, even if the right code is sent next', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload);
    const otp = lastOtpFor(payload.email)!;
    for (let i = 0; i < 5; i++) await api().post('/api/auth/verify-otp').send({ email: payload.email, otp: '000000' });
    expect((await api().post('/api/auth/verify-otp').send({ email: payload.email, otp })).status).toBe(400);
  });

  it('TC-AUTH-017 the OTP is stored hashed, never in plain text', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload);
    const user = await User.findOne({ email: payload.email });
    expect(user!.otp?.code).toMatch(/^[0-9a-f]{64}$/);
    expect(user!.otp?.code).not.toBe(lastOtpFor(payload.email));
  });
});

describe('Auth — resend OTP (POST /api/auth/resend-otp)', () => {
  it('TC-AUTH-020 after the 60s cooldown, resend issues a fresh code that replaces the old one', async () => {
    const payload = registerPayload();
    await api().post('/api/auth/register').send(payload);
    const first = lastOtpFor(payload.email)!;
    // Within the cooldown nothing is re-sent
    await api().post('/api/auth/resend-otp').send({ email: payload.email, purpose: 'verify-email' }).expect(200);
    expect(lastOtpFor(payload.email)).toBe(first);
    // Age the code past the cooldown window
    await User.collection.updateOne({ email: payload.email }, { $set: { 'otp.issuedAt': new Date(Date.now() - 2 * 60_000) } });
    const res = await api().post('/api/auth/resend-otp').send({ email: payload.email, purpose: 'verify-email' });
    expect(res.status).toBe(200);
    const second = lastOtpFor(payload.email)!;
    expect(second).not.toBe(first);
    expect((await api().post('/api/auth/verify-otp').send({ email: payload.email, otp: first })).status).toBe(400);
    expect((await api().post('/api/auth/verify-otp').send({ email: payload.email, otp: second })).status).toBe(200);
  });

  it('TC-AUTH-021 verify-email resend answers identically for unknown, verified and pending accounts', async () => {
    const owner = await createOwner();
    const unknown = await api().post('/api/auth/resend-otp').send({ email: 'ghost@example.test', purpose: 'verify-email' });
    const verified = await api().post('/api/auth/resend-otp').send({ email: owner.email, purpose: 'verify-email' });
    expect(unknown.status).toBe(200);
    expect(verified.status).toBe(200);
    expect(unknown.body).toEqual(verified.body);
    expect(lastOtpFor(owner.email)).toBeUndefined();
  });

  it('TC-AUTH-022 reset-password resend never reveals whether an account exists', async () => {
    const owner = await createOwner();
    const known = await api().post('/api/auth/resend-otp').send({ email: owner.email, purpose: 'reset-password' });
    const unknown = await api().post('/api/auth/resend-otp').send({ email: 'ghost@example.test', purpose: 'reset-password' });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
    expect(lastOtpFor(owner.email, 'reset-password')).toBeDefined();
  });

  it('TC-AUTH-023 validates email/purpose', async () => {
    expect((await api().post('/api/auth/resend-otp').send({ email: 'a@b.c' })).status).toBe(400);
    const bad = await api().post('/api/auth/resend-otp').send({ email: 'a@b.c', purpose: 'login' });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("purpose must be 'verify-email' or 'reset-password'");
  });
});

describe('Auth — onboarding (company + business)', () => {
  it('TC-AUTH-030 @smoke completes onboarding: company details then business details', async () => {
    const { token } = await registerAndVerify();
    const company = await as(token).post('/api/auth/profile/company').send(companyPayload());
    expect(company.status).toBe(200);
    expect(company.body.company).toEqual({ name: 'Acme Pvt Ltd', website: 'https://acme.example', industry: 'IT / SaaS', size: '11-50' });

    const business = await as(token).post('/api/auth/profile/business').send(businessPayload());
    expect(business.status).toBe(200);
    expect(business.body).toMatchObject({ message: 'Onboarding complete!', user: { onboardingComplete: true } });

    const me = await as(token).get('/api/auth/me').expect(200);
    expect(me.body.user.business).toMatchObject({ legalEntity: 'LLC', country: 'India' });
  });

  it('TC-AUTH-031 company step requires companyName, industry and size', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/auth/profile/company').send({ companyName: 'X' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Company name must be 2 to 120 characters');
  });

  it('TC-AUTH-032 business step requires legalEntity and country', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/auth/profile/business').send({ legalEntity: 'LLP' });
    expect(res.status).toBe(400);
  });

  it('TC-AUTH-033 onboarding endpoints require auth', async () => {
    expect((await api().post('/api/auth/profile/company').send(companyPayload())).status).toBe(401);
    expect((await api().post('/api/auth/profile/business').send(businessPayload())).status).toBe(401);
  });

  it('TC-AUTH-034 an Admin team member can update the workspace company profile; a non-admin cannot', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    const rep = await createMember(owner, { accessLevel: 'Executive', permissions: { leads: { read: true } } });
    expect((await as(admin.token).post('/api/auth/profile/company').send(companyPayload({ companyName: 'Renamed' }))).status).toBe(200);
    expect((await User.findById(owner.id))!.company.name).toBe('Renamed');
    expect((await as(rep.token).post('/api/auth/profile/company').send(companyPayload())).status).toBe(403);
  });
});

describe('Auth — login (POST /api/auth/login)', () => {
  it('TC-AUTH-040 @smoke an owner logs in with email + password and gets an owner JWT', async () => {
    const owner = await createOwner();
    const res = await api().post('/api/auth/login').send({ email: owner.email, password: DEFAULT_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'Login successful', token: expect.any(String), user: { id: owner.id, accountType: 'owner' } });
    expect(res.body.user).not.toHaveProperty('password');
    await as(res.body.token).get('/api/auth/me').expect(200);
  });

  it('TC-AUTH-041 wrong password and unknown email return the same 401 (no user enumeration)', async () => {
    const owner = await createOwner();
    const wrong = await api().post('/api/auth/login').send({ email: owner.email, password: 'WrongPass1!' });
    const unknown = await api().post('/api/auth/login').send({ email: 'ghost@example.test', password: 'WrongPass1!' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  it('TC-AUTH-042 an unverified owner is blocked with 403', async () => {
    const owner = await createOwner({ isVerified: false });
    const res = await api().post('/api/auth/login').send({ email: owner.email, password: DEFAULT_PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EMAIL_NOT_VERIFIED'); // D-04: the app opens the verify step; a fresh code was sent
    expect(res.body.email).toBe(owner.email);
  });

  it('TC-AUTH-043 400 when email or password is missing', async () => {
    expect((await api().post('/api/auth/login').send({ email: 'a@b.c' })).status).toBe(400);
    expect((await api().post('/api/auth/login').send({})).status).toBe(400);
  });

  it('TC-AUTH-044 email matching is case-insensitive', async () => {
    const owner = await createOwner();
    const res = await api().post('/api/auth/login').send({ email: owner.email.toUpperCase(), password: DEFAULT_PASSWORD });
    expect(res.status).toBe(200);
  });

  it('TC-AUTH-045 @smoke a team member logs in, a pending invite becomes active', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { status: 'pending', firstLogin: true, permissions: { leads: { read: true } } });
    const res = await api().post('/api/auth/login').send({ email: m.email, password: DEFAULT_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: m.id, accountType: 'member', firstLogin: true });
    expect(res.body.user.permissions.find((p: any) => p.module === 'leads').permission.read).toBe(true);
    expect((await TeamMember.findById(m.id))!.status).toBe('active');
  });

  it.each([
    ['suspended', 'Your access has been suspended. Contact your workspace admin.'],
    ['archived', 'This account has been archived.'],
  ])('TC-AUTH-046 a %s member cannot log in (403)', async (status, message) => {
    const owner = await createOwner();
    const m = await createMember(owner, { status: status as any });
    const res = await api().post('/api/auth/login').send({ email: m.email, password: DEFAULT_PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(message);
  });

  it('TC-AUTH-047 a deleted member cannot log in', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    await TeamMember.updateOne({ _id: m.id }, { isDeleted: true });
    expect((await api().post('/api/auth/login').send({ email: m.email, password: DEFAULT_PASSWORD })).status).toBe(401);
  });
});

describe('Auth — current user (GET /api/auth/me)', () => {
  it('TC-AUTH-050 returns the owner profile with workspace settings and no password', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).get('/api/auth/me');
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      id: owner.id,
      accountType: 'owner',
      currency: 'INR',
      wfhSettings: { enabled: true, maxDaysPerRequest: 5 },
      leadAutoAssign: { enabled: false },
      attendanceSettings: { dailyRequiredHours: 8, minimumPresentHours: 8, minimumHalfDayHours: 4, weeklyOffDays: [0, 6], workingDays: [1, 2, 3, 4, 5], weeklyRequiredHours: 40 },
    });
    expect(JSON.stringify(res.body)).not.toContain('password');
  });

  it('TC-AUTH-051 returns the member profile without the temp password', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const res = await as(m.token).get('/api/auth/me').expect(200);
    expect(res.body.user).toMatchObject({ id: m.id, accountType: 'member', status: 'active' });
    expect(JSON.stringify(res.body)).not.toContain('tempPassword');
  });

  it('TC-AUTH-052 401 without a token, 401 with a tampered token', async () => {
    expect((await api().get('/api/auth/me')).status).toBe(401);
    const owner = await createOwner();
    expect((await as(owner.token.slice(0, -2) + 'xx').get('/api/auth/me')).status).toBe(401);
  });

  it('TC-AUTH-053 404 when the account behind a valid token was removed', async () => {
    const owner = await createOwner();
    await User.deleteOne({ _id: owner.id });
    expect((await as(owner.token).get('/api/auth/me')).status).toBe(404);
  });
});

describe('Auth — forgot / reset password', () => {
  it('TC-AUTH-060 @smoke full reset flow: request code → reset → log in with the new password', async () => {
    const owner = await createOwner();
    const fp = await api().post('/api/auth/forgot-password').send({ email: owner.email });
    expect(fp.status).toBe(200);
    const otp = lastOtpFor(owner.email, 'reset-password')!;

    const reset = await api().post('/api/auth/reset-password').send({ email: owner.email, otp, newPassword: 'BrandNew#2026' });
    expect(reset.status).toBe(200);

    expect((await api().post('/api/auth/login').send({ email: owner.email, password: DEFAULT_PASSWORD })).status).toBe(401);
    expect((await api().post('/api/auth/login').send({ email: owner.email, password: 'BrandNew#2026' })).status).toBe(200);
  });

  it('TC-AUTH-061 forgot-password responds identically for unknown emails', async () => {
    const owner = await createOwner();
    const a = await api().post('/api/auth/forgot-password').send({ email: owner.email });
    const b = await api().post('/api/auth/forgot-password').send({ email: 'ghost@example.test' });
    expect(a.body).toEqual(b.body);
    expect(outbox.filter((m) => m.to === 'ghost@example.test')).toHaveLength(0);
  });

  it('TC-AUTH-062 reset rejects a wrong / verify-purpose / reused code', async () => {
    const owner = await createOwner();
    await api().post('/api/auth/forgot-password').send({ email: owner.email });
    const otp = lastOtpFor(owner.email, 'reset-password')!;
    expect((await api().post('/api/auth/reset-password').send({ email: owner.email, otp: '000000', newPassword: 'NewPass#123' })).status).toBe(400);
    await api().post('/api/auth/reset-password').send({ email: owner.email, otp, newPassword: 'NewPass#123' }).expect(200);
    expect((await api().post('/api/auth/reset-password').send({ email: owner.email, otp, newPassword: 'Other#1234' })).status).toBe(400);
  });

  it('TC-AUTH-063 reset requires all fields; an unknown user gets a generic 400 (no enumeration)', async () => {
    expect((await api().post('/api/auth/forgot-password').send({})).status).toBe(400);
    expect((await api().post('/api/auth/reset-password').send({ email: 'a@b.c', otp: '1' })).status).toBe(400);
    expect((await api().post('/api/auth/reset-password').send({ email: 'ghost@example.test', otp: '123456', newPassword: 'x'.repeat(10) })).status).toBe(400);
  });

  it('TC-AUTH-064 resetting with the emailed code also verifies an unverified account (D-04: no one is stuck)', async () => {
    const owner = await createOwner({ isVerified: false });
    await api().post('/api/auth/forgot-password').send({ email: owner.email });
    const res = await api().post('/api/auth/reset-password').send({ email: owner.email, otp: lastOtpFor(owner.email), newPassword: 'NewPass#123' });
    expect(res.status).toBe(200);
    expect((await api().post('/api/auth/login').send({ email: owner.email, password: 'NewPass#123' })).status).toBe(200);
  });

  it('TC-AUTH-065 a password reset signs out sessions issued before it (D-06)', async () => {
    const owner = await createOwner();
    await new Promise((r) => setTimeout(r, 1100)); // token iat has 1-second resolution
    await api().post('/api/auth/forgot-password').send({ email: owner.email });
    await api().post('/api/auth/reset-password').send({ email: owner.email, otp: lastOtpFor(owner.email), newPassword: 'NewPass#123' }).expect(200);
    expect((await as(owner.token).get('/api/auth/me')).status).toBe(401);
  });

  it('TC-AUTH-066 changing the password signs out the old token but returns a fresh working one (D-06)', async () => {
    const owner = await createOwner();
    await new Promise((r) => setTimeout(r, 1100));
    const res = await as(owner.token).post('/api/auth/change-password').send({ currentPassword: DEFAULT_PASSWORD, newPassword: 'Changed#2026' });
    expect(res.status).toBe(200);
    expect((await as(owner.token).get('/api/auth/me')).status).toBe(401);
    expect((await as(res.body.token).get('/api/auth/me')).status).toBe(200);
  });
});

describe('Auth — change password (POST /api/auth/change-password)', () => {
  it('TC-AUTH-070 owner changes password with the correct current password', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/auth/change-password').send({ currentPassword: DEFAULT_PASSWORD, newPassword: 'Changed#2026' });
    expect(res.status).toBe(200);
    expect((await api().post('/api/auth/login').send({ email: owner.email, password: 'Changed#2026' })).status).toBe(200);
  });

  it('TC-AUTH-071 wrong current password → 401; same password → 400; missing → 400', async () => {
    const owner = await createOwner();
    const wrong = await as(owner.token).post('/api/auth/change-password').send({ currentPassword: 'nope-nope', newPassword: 'Changed#2026' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('INCORRECT_CURRENT_PASSWORD');
    expect((await as(owner.token).post('/api/auth/change-password').send({ currentPassword: DEFAULT_PASSWORD, newPassword: DEFAULT_PASSWORD })).status).toBe(400);
    expect((await as(owner.token).post('/api/auth/change-password').send({ newPassword: 'x' })).status).toBe(400);
  });

  it('TC-AUTH-072 member first-login password change clears firstLogin', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { firstLogin: true });
    const wrong = await as(m.token).post('/api/auth/change-password').send({ currentPassword: 'nope-nope', newPassword: 'Mine#2026!' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('INCORRECT_CURRENT_PASSWORD');
    const res = await as(m.token).post('/api/auth/change-password').send({ currentPassword: DEFAULT_PASSWORD, newPassword: 'Mine#2026!' });
    expect(res.status).toBe(200);
    expect(res.body.firstLogin).toBe(false);
    const login = await api().post('/api/auth/login').send({ email: m.email, password: 'Mine#2026!' });
    expect(login.body.user.firstLogin).toBe(false);
  });

  it('TC-AUTH-073 requires authentication', async () => {
    expect((await api().post('/api/auth/change-password').send({ currentPassword: 'a', newPassword: 'b' })).status).toBe(401);
  });
});

describe('Auth — workspace settings', () => {
  it('TC-AUTH-080 owner updates the workspace currency', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).put('/api/auth/settings/currency').send({ currency: 'USD' });
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('USD');
  });

  it('TC-AUTH-081 rejects an unsupported or missing currency', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).put('/api/auth/settings/currency').send({ currency: 'BTC' })).status).toBe(400);
    expect((await as(owner.token).put('/api/auth/settings/currency').send({})).status).toBe(400);
  });

  it('TC-AUTH-082 a non-admin member cannot change currency (403)', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { accessLevel: 'Manager' });
    expect((await as(m.token).put('/api/auth/settings/currency').send({ currency: 'USD' })).status).toBe(403);
  });

  it('TC-AUTH-083 toggles lead auto-assign (boolean only)', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).put('/api/auth/settings/lead-auto-assign').send({ enabled: 'yes' })).status).toBe(400);
    const res = await as(owner.token).put('/api/auth/settings/lead-auto-assign').send({ enabled: true });
    expect(res.status).toBe(200);
    expect(res.body.leadAutoAssign.enabled).toBe(true);
  });

  it('TC-AUTH-084 updates attendance thresholds and weekly-off days', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).put('/api/auth/settings/attendance').send({
      dailyRequiredHours: 9, minimumPresentHours: 8, minimumHalfDayHours: 4, weeklyOffDays: [0],
    });
    expect(res.status).toBe(200);
    expect(res.body.attendanceSettings).toEqual({
      dailyRequiredHours: 9, minimumPresentHours: 8, minimumHalfDayHours: 4,
      weeklyOffDays: [0], workingDays: [1, 2, 3, 4, 5, 6], weeklyRequiredHours: 54,
    });
  });

  it.each([
    [{ dailyRequiredHours: 25 }, 'dailyRequiredHours must be a number between 1 and 24'],
    [{ minimumPresentHours: 0 }, 'minimumPresentHours must be a number between 1 and 24'],
    [{ minimumHalfDayHours: 8 }, 'minimumHalfDayHours must be less than minimumPresentHours, which must be less than or equal to dailyRequiredHours'],
    [{ minimumPresentHours: 9 }, 'minimumHalfDayHours must be less than minimumPresentHours, which must be less than or equal to dailyRequiredHours'],
    [{ weeklyOffDays: [7] }, 'weeklyOffDays must be an array of integers 0-6 (0=Sunday … 6=Saturday)'],
    [{ weeklyOffDays: [0, 1, 2, 3, 4, 5, 6] }, 'At least one working day must remain — weeklyOffDays cannot include all 7 days'],
  ])('TC-AUTH-085 rejects invalid attendance settings %j', async (body, message) => {
    const owner = await createOwner();
    const res = await as(owner.token).put('/api/auth/settings/attendance').send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-AUTH-086 attendance settings are owner-only (even Admin members get 403)', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expect((await as(admin.token).put('/api/auth/settings/attendance').send({ dailyRequiredHours: 8 })).status).toBe(403);
  });
});
