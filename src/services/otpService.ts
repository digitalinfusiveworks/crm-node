import User, { IUser } from '../models/User';
import { OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_SECONDS, otpMatches } from '../utils/otp';

type Purpose = 'verify-email' | 'reset-password';

/**
 * Check a submitted one-time code — brute-force safe.
 *
 * The attempt is counted BEFORE the code is compared, in one atomic update that
 * also requires the code to be live (right purpose, unexpired, attempts left).
 * Counting first is what makes this hold under parallel requests: firing a
 * thousand guesses at once still only gets OTP_MAX_ATTEMPTS of them past the
 * gate, because each must win its own $inc. (Compare-then-count would let every
 * one of them compare before any counter moved.)
 *
 * Every failure — unknown email, no code, wrong purpose, expired, out of
 * attempts, wrong code — returns the same `null`, so the caller can give one
 * generic answer and nothing reveals whether the account exists.
 *
 * On a wrong guess that uses the last attempt the code is destroyed, so the
 * person has to request a new one.
 */
export async function consumeOtpAttempt(
  email: unknown,
  purpose: Purpose,
  submitted: unknown,
  opts: { acceptVerifyCodeIfUnverified?: boolean } = {},
): Promise<IUser | null> {
  if (typeof email !== 'string' || !email.trim()) return null;

  const user = await User.findOneAndUpdate(
    {
      email,
      // A password reset asked for on a never-verified account is sent as a verify-email code (so it can't overwrite
      // a pending verification code, D-25) — that code, and only for an unverified account, is good for the reset too.
      ...(opts.acceptVerifyCodeIfUnverified && purpose === 'reset-password'
        ? { $or: [{ 'otp.purpose': 'reset-password' }, { 'otp.purpose': 'verify-email', isVerified: false }] }
        : { 'otp.purpose': purpose }),
      'otp.code': { $nin: [null, ''] },
      'otp.expiresAt': { $gt: new Date() },
      'otp.attempts': { $lt: OTP_MAX_ATTEMPTS },
    },
    { $inc: { 'otp.attempts': 1 } },
    { returnDocument: 'after' },
  );
  if (!user) return null;

  if (otpMatches(user.otp?.code, submitted)) return user;

  if ((user.otp?.attempts ?? 0) >= OTP_MAX_ATTEMPTS) {
    await User.updateOne({ _id: user._id }, { $set: { 'otp.code': null, 'otp.expiresAt': null, 'otp.purpose': null } });
  }
  return null;
}

/**
 * True if a code for this purpose was issued less than the cooldown ago. Callers
 * answer exactly as if they had sent one, so the cooldown is invisible to anyone
 * probing which emails exist.
 */
export function withinResendCooldown(user: Pick<IUser, 'otp'> | null | undefined, purpose: Purpose, now = Date.now()): boolean {
  const o = user?.otp;
  if (!o || o.purpose !== purpose || !o.issuedAt) return false;
  return now - new Date(o.issuedAt).getTime() < OTP_RESEND_COOLDOWN_SECONDS * 1000;
}
