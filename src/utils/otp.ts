import crypto from 'crypto';
// Shared OTP generation/expiry helpers — used by both the register→verify-otp
// flow and the forgot-password→reset-password flow (see controllers/auth.ts).
// A single 6-digit code is generated per request and stored on the user's own
// `otp` subdocument (see models/User.ts) rather than a global constant, so
// codes are per-user, single-use (cleared once consumed) and time-limited.

export const OTP_EXPIRY_MINUTES = 10;
/** Wrong guesses allowed per issued code; the code is dead after this many. */
export const OTP_MAX_ATTEMPTS = 5;
/** A fresh code can't be requested again inside this window (stops email bombing). */
export const OTP_RESEND_COOLDOWN_SECONDS = 60;

/**
 * Codes are stored as an HMAC, never in plain text, so a leaked database (or a
 * log of it) doesn't hand out working codes. The key is OTP_PEPPER when set,
 * otherwise JWT_SECRET (which startup validation guarantees exists).
 */
function otpKey(): string {
  const k = process.env.OTP_PEPPER || process.env.JWT_SECRET;
  if (!k) throw new Error('JWT_SECRET (or OTP_PEPPER) must be set to hash one-time codes');
  return k;
}

export function hashOtp(code: string): string {
  return crypto.createHmac('sha256', otpKey()).update(String(code)).digest('hex');
}

const HASH_RE = /^[0-9a-f]{64}$/;

/**
 * Constant-time check of a submitted code against what is stored. A stored
 * value that isn't a hash is a plain-text code issued before this change — it
 * still validates (codes live 10 minutes, so that only matters across the
 * deploy) by hashing it first, so the comparison is the same either way.
 */
export function otpMatches(stored: string | null | undefined, submitted: unknown): boolean {
  if (!stored || submitted === undefined || submitted === null) return false;
  const a = Buffer.from(HASH_RE.test(stored) ? stored : hashOtp(stored), 'utf8');
  const b = Buffer.from(hashOtp(String(submitted).trim()), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}


export const DEV_OTP = '123456';

export function generateOtp(): string {

  // Opt-in only, so a missing NODE_ENV can never enable it on a real server.
  if (process.env.ALLOW_DEV_OTP === 'true' && process.env.NODE_ENV !== 'production') {
    return DEV_OTP;
  }

  // Production: a real 6-digit numeric code, always zero-padded (Math.random()
  // alone can't be trusted not to occasionally land under 100000).
  return String(crypto.randomInt(100000, 1000000));
}

export function otpExpiryDate(): Date {
  return new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
}