import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

process.env.JWT_SECRET = 'x'.repeat(8) + 'unit-test-secret-for-hashing-otps-0123456789';

import { hashOtp, otpMatches, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_SECONDS } from '../src/utils/otp';
import { withinResendCooldown, consumeOtpAttempt } from '../src/services/otpService';
import { rateLimit, emailKey } from '../src/middleware/rateLimit';
import { validateEnv, weakSecretReason } from '../src/config/envCheck';
import { encryptValue, decryptValue } from '../src/utils/encryption';
import User from '../src/models/User';

// ── OTP hashing ───────────────────────────────────────────────────────────────
test('a stored OTP is a hash, never the code', () => {
  const h = hashOtp('123456');
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.ok(!h.includes('123456'));
  assert.equal(hashOtp('123456'), h);
  assert.notEqual(hashOtp('123457'), h);
});

test('otpMatches accepts the right code and rejects everything else', () => {
  const h = hashOtp('654321');
  assert.equal(otpMatches(h, '654321'), true);
  assert.equal(otpMatches(h, ' 654321 '), true);
  assert.equal(otpMatches(h, 654321), true);
  assert.equal(otpMatches(h, '654320'), false);
  assert.equal(otpMatches(h, ''), false);
  assert.equal(otpMatches(h, undefined), false);
  assert.equal(otpMatches(null, '654321'), false);
  assert.equal(otpMatches('', '654321'), false);
});

test('a plain-text code issued before the change still validates (only across the deploy)', () => {
  assert.equal(otpMatches('123456', '123456'), true);
  assert.equal(otpMatches('123456', '123457'), false);
});

// ── resend cooldown ───────────────────────────────────────────────────────────
test('resend cooldown applies only to the same purpose, inside the window', () => {
  const now = Date.now();
  const fresh = { otp: { purpose: 'reset-password', issuedAt: new Date(now - 10_000) } } as any;
  assert.equal(withinResendCooldown(fresh, 'reset-password', now), true);
  assert.equal(withinResendCooldown(fresh, 'verify-email', now), false);
  const old = { otp: { purpose: 'reset-password', issuedAt: new Date(now - (OTP_RESEND_COOLDOWN_SECONDS + 1) * 1000) } } as any;
  assert.equal(withinResendCooldown(old, 'reset-password', now), false);
  assert.equal(withinResendCooldown({ otp: {} } as any, 'reset-password', now), false);
  assert.equal(withinResendCooldown(null, 'reset-password', now), false);
});

// ── consumeOtpAttempt (the User model's atomic update is faked in memory) ─────
function fakeUser(code = '123456') {
  const doc: any = {
    _id: 'u1', email: 'a@b.co',
    otp: { code: hashOtp(code), purpose: 'verify-email', expiresAt: new Date(Date.now() + 600_000), attempts: 0 },
  };
  (User as any).findOneAndUpdate = async (filter: any, update: any) => {
    const o = doc.otp;
    if (filter.email !== doc.email) return null;
    if (o.purpose !== filter['otp.purpose'] || !o.code || o.expiresAt <= new Date()) return null;
    if (o.attempts >= filter['otp.attempts'].$lt) return null;
    o.attempts += update.$inc['otp.attempts'];
    return doc;
  };
  (User as any).updateOne = async (_f: any, u: any) => {
    for (const [k, v] of Object.entries(u.$set)) doc.otp[k.replace('otp.', '')] = v;
  };
  return doc;
}

test('the right code is accepted; an unknown email gets the same null as a wrong code', async () => {
  fakeUser();
  assert.ok(await consumeOtpAttempt('a@b.co', 'verify-email', '123456'));
  fakeUser();
  assert.equal(await consumeOtpAttempt('nobody@b.co', 'verify-email', '123456'), null);
  assert.equal(await consumeOtpAttempt('a@b.co', 'verify-email', '000000'), null);
  assert.equal(await consumeOtpAttempt('a@b.co', 'reset-password', '123456'), null, 'wrong purpose');
  assert.equal(await consumeOtpAttempt(undefined, 'verify-email', '123456'), null);
});

test(`after ${OTP_MAX_ATTEMPTS} wrong guesses even the RIGHT code is refused`, async () => {
  const doc = fakeUser();
  for (let i = 0; i < OTP_MAX_ATTEMPTS; i++) assert.equal(await consumeOtpAttempt('a@b.co', 'verify-email', '999999'), null);
  assert.equal(doc.otp.code, null, 'the code is destroyed');
  assert.equal(await consumeOtpAttempt('a@b.co', 'verify-email', '123456'), null);
});

test('parallel guesses cannot get past the attempt limit', async () => {
  const doc = fakeUser();
  const results = await Promise.all(Array.from({ length: 200 }, (_, i) => consumeOtpAttempt('a@b.co', 'verify-email', String(100000 + i))));
  assert.ok(results.every((r) => r === null));
  assert.ok(doc.otp.attempts <= OTP_MAX_ATTEMPTS, `only ${OTP_MAX_ATTEMPTS} guesses were ever compared (saw ${doc.otp.attempts})`);
});

// ── rate limiter ──────────────────────────────────────────────────────────────
function run(mw: any, req: any) {
  const res: any = new EventEmitter();
  res.statusCode = 200; res.headers = {}; res.body = null; let nexted = false;
  res.setHeader = (k: string, v: any) => { res.headers[k] = v; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  mw(req, res, () => { nexted = true; });
  return { res, nexted };
}

test('the limiter lets max through, then answers 429 with Retry-After', () => {
  const mw = rateLimit({ windowMs: 60_000, max: 3 });
  const req = { ip: '1.1.1.1', body: {} };
  for (let i = 0; i < 3; i++) assert.equal(run(mw, req).nexted, true);
  const blocked = run(mw, req);
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.ok(Number(blocked.res.headers['Retry-After']) > 0);
  assert.equal(run(mw, { ip: '2.2.2.2', body: {} }).nexted, true, 'another IP is unaffected');
});

test('per-account keys are case-insensitive and independent of IP', () => {
  const mw = rateLimit({ windowMs: 60_000, max: 2, key: emailKey('login') });
  assert.equal(run(mw, { ip: '1.1.1.1', body: { email: 'Bob@x.com' } }).nexted, true);
  assert.equal(run(mw, { ip: '9.9.9.9', body: { email: ' bob@X.com ' } }).nexted, true);
  assert.equal(run(mw, { ip: '5.5.5.5', body: { email: 'bob@x.com' } }).nexted, false, 'a third try from yet another IP is blocked');
  assert.equal(run(mw, { ip: '5.5.5.5', body: { email: 'alice@x.com' } }).nexted, true);
});

test('skipSuccessful: good logins do not use up the budget, failures do', () => {
  const mw = rateLimit({ windowMs: 60_000, max: 2, skipSuccessful: true });
  const req = { ip: '3.3.3.3', body: {} };
  for (let i = 0; i < 10; i++) { const r = run(mw, req); r.res.statusCode = 200; r.res.emit('finish'); }
  assert.equal(run(mw, req).nexted, true, 'ten successes later, still allowed');
  for (let i = 0; i < 2; i++) { const r = run(mw, req); r.res.statusCode = 401; r.res.emit('finish'); }
  assert.equal(run(mw, req).nexted, false, 'failures are what lock it');
});

// ── startup environment validation ────────────────────────────────────────────
const GOOD = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4';
test('a missing JWT_SECRET or MONGO_URI is a startup error', () => {
  const r = validateEnv({ NODE_ENV: 'development' } as any);
  assert.equal(r.errors.length, 2);
  assert.ok(r.errors.some((e) => e.includes('JWT_SECRET')));
});

test('a weak JWT_SECRET is fatal in production and only a warning elsewhere', () => {
  assert.ok(weakSecretReason('short'));
  assert.ok(weakSecretReason('secret'));
  assert.ok(weakSecretReason('a'.repeat(40)));
  assert.equal(weakSecretReason(GOOD), null);
  const dev = validateEnv({ NODE_ENV: 'development', MONGO_URI: 'm', JWT_SECRET: 'short' } as any);
  assert.equal(dev.errors.length, 0);
  assert.equal(dev.warnings.length, 1);
  const prod = validateEnv({ NODE_ENV: 'production', MONGO_URI: 'm', JWT_SECRET: 'short' } as any);
  assert.equal(prod.errors.length, 1);
  const hatch = validateEnv({ NODE_ENV: 'production', MONGO_URI: 'm', JWT_SECRET: 'short', ALLOW_WEAK_JWT_SECRET: 'true' } as any);
  assert.equal(hatch.errors.length, 0);
});

test('a good production config passes (with a nudge to set DOCUMENT_ENCRYPTION_KEY)', () => {
  const r = validateEnv({ NODE_ENV: 'production', MONGO_URI: 'm', JWT_SECRET: GOOD } as any);
  assert.equal(r.errors.length, 0);
  assert.ok(r.warnings.some((w) => w.includes('DOCUMENT_ENCRYPTION_KEY')));
});

// ── identity-document encryption ──────────────────────────────────────────────
test('encryption round-trips, and refuses to run with no key at all (no hard-coded fallback)', () => {
  // Take away every key the code can use, including any already set on this computer.
  const names = ['JWT_SECRET', 'DOCUMENT_ENCRYPTION_KEY', 'ENCRYPTION_KEY'];
  const saved = names.map((n) => [n, process.env[n]] as const);
  assert.equal(decryptValue(encryptValue('ABCDE1234F')), 'ABCDE1234F');
  names.forEach((n) => delete process.env[n]);
  try { assert.throws(() => encryptValue('ABCDE1234F'), /must be set/); }
  finally { saved.forEach(([n, v]) => { if (v !== undefined) process.env[n] = v; }); }
});

test('DEMO_PAYMENTS in production raises a warning, not in development', () => {
  const base = { MONGO_URI: 'm', JWT_SECRET: GOOD, DEMO_PAYMENTS: 'true' };
  assert.ok(validateEnv({ ...base, NODE_ENV: 'production' } as any).warnings.some((w) => w.includes('DEMO_PAYMENTS')));
  assert.ok(!validateEnv({ ...base, NODE_ENV: 'development' } as any).warnings.some((w) => w.includes('DEMO_PAYMENTS')));
});
