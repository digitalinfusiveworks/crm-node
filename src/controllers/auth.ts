import { recordEmployeeActivation, issueMemberResetLink } from '../services/employeeAccess';
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import User, { CURRENCIES, IUser } from '../models/User';
import TeamMember from '../models/TeamMember';
import { REGISTRATION_MODULE_KEYS } from '../config/registrationModules';
// AccountManager model is registered via controllers/accountManager.ts (loaded
// through routes/accountManager.ts in index.ts) — populate('accountManagerId', ...)
// below resolves against that registration by ref name, no direct import needed here.
import { ensureEarnedLeaveType } from './leave';
import { ensureBalancesForMember } from '../services/leaveBalanceService';
import { validatePhone } from '../utils/phone';
import { validateAccount, validateCompany, validateBusiness, checkPassword } from '../utils/registrationValidation';
import { ensureDefaultShift, getWorkspaceWeeklyOffDays } from './shift';
import { autoAssignRandomAccountManager, resolveAvatarUrl } from './accountManager';
import { getEligibleAssignees } from '../services/leadAssignmentService';



import { generateOtp, otpExpiryDate, hashOtp, OTP_EXPIRY_MINUTES, OTP_RESEND_COOLDOWN_SECONDS } from '../utils/otp';
import { revokeToken } from '../services/tokenRevocation';
import { consumeOtpAttempt, withinResendCooldown } from '../services/otpService';

// A real bcrypt hash of nothing in particular. Compared against when the email is
// unknown so a login for a missing account costs the same as one for a real
// account — response time then can't be used to find out which emails exist.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('not-a-real-password', 10);
import { sendOtpEmail, sendWelcomeEmail } from '../services/emailService';
import { queueSignupAccountManagerIntroduction } from '../services/emailNotificationService';
import { getEmailProvider } from '../services/emailProvider';
import { memberHasSeat, invalidateEntitlements } from '../services/entitlementService';
import { ensureSignupTrial } from '../services/payments/trialService';
import { isWorkspaceSuspended, SUSPENDED_BODY } from '../services/workspaceAccess';
import { mayUseWorkspace, releaseSlot, holderKey, SINGLE_SESSION_BODY } from '../services/singleSession';
import {
  attributeReferralForUser,
  trackReferralClick as forwardReferralClick,
  checkReferralCode,
  normalizeReferralCode,
  publicReason,
  refreshReferralAfterCompanyStep,
} from '../services/affiliateService';


async function withResolvedManagerAvatar(manager: any): Promise<any> {
  if (!manager) return null;
  const avatarUrl = await resolveAvatarUrl(manager);
  return { ...manager.toObject(), avatarUrl };
}

// Generates a fresh OTP, stores it on the user (single-use, purpose-scoped,
// see models/User.ts), and emails it. Shared by register(), forgotPassword(),
// and resendOtp() so all three stay in lockstep. Sending is best-effort — a
// transient email-provider hiccup shouldn't fail the caller's request.
//
// NODE_ENV !== 'production' (local/dev/test): generateOtp() already returns
// the fixed DEV_OTP ('123456', see utils/otp.ts), and by default the Brevo
// send is skipped (EMAIL_DELIVERY_MODE defaults to 'log' outside production)
// — logged to the console instead — so local development never needs
// BREVO_SMTP_* configured. Set EMAIL_DELIVERY_MODE=smtp to send for real
// locally. Production is unchanged: a real random code, always emailed via Brevo.
async function issueOtp(user: IUser, purpose: 'verify-email' | 'reset-password'): Promise<void> {
  const otp = generateOtp();
  // Only a hash is stored (see utils/otp.ts); the plain code exists just long
  // enough to be emailed. `attempts` is the wrong-guess counter for this code.
  const otpDoc = { code: hashOtp(otp), expiresAt: otpExpiryDate(), purpose, attempts: 0, issuedAt: new Date() };
  // Atomic field update instead of user.save(): save() re-validates the WHOLE
  // user document, so an older account missing a now-required field would
  // throw here and the code would silently never be stored.
  const result = await User.updateOne({ _id: user._id }, { $set: { otp: otpDoc } });
  if (result.matchedCount !== 1) {
    throw new Error(`[issueOtp:${purpose}] could not store OTP for ${user.email}`);
  }
  user.otp = otpDoc;

  // Outside production the email provider defaults to 'log' mode, so the code
  // is only printed here. Set EMAIL_DELIVERY_MODE=smtp in .env to really send
  // it through Brevo locally (the code is still the fixed DEV_OTP).
  if (getEmailProvider().name === 'log') {
    // Never write a live code to logs in production, even if delivery is set to 'log'.
    if (process.env.NODE_ENV === 'production') return;
    console.log(`[issueOtp:${purpose}] DEV MODE — OTP for ${user.email}: ${otp}, valid until ${otpDoc.expiresAt.toISOString()} (email not sent — set EMAIL_DELIVERY_MODE=smtp to send)`);
    return;
  }

  try {
    await sendOtpEmail(user.email, otp, purpose, OTP_EXPIRY_MINUTES);
  } catch (err) {
    console.error(`[issueOtp:${purpose}] failed to send OTP email`, err);
  }
}

/**
 * Which OTP slot a password-reset code goes in. The account has ONE slot (user.otp), so a reset code for an account that
 * never verified its email would overwrite its pending verification code (D-25). Such accounts get a verify-email code
 * instead — resetPassword accepts it too (only while the account is unverified), so one code does both jobs.
 */
function resetPurposeFor(user: Pick<IUser, 'isVerified'>): 'verify-email' | 'reset-password' {
  return user.isVerified ? 'reset-password' : 'verify-email';
}

export function signToken(userId: string, extra: Record<string, unknown> = {}): string {
  const secret = process.env.JWT_SECRET!;
  const expiresIn = process.env.JWT_EXPIRES_IN || '24h';
  return jwt.sign({ id: userId, ...extra }, secret, { expiresIn } as jwt.SignOptions);
}

/** Fresh session token for a member (carries the current accessVersion). */
function memberToken(member: any): string {
  return signToken(String(member._id), { accountType: 'member', role: member.role?._id ?? member.role, invitedBy: member.invitedBy, accessVersion: member.accessVersion || 0 });
}

// POST /api/auth/register
export async function register(req: Request, res: Response): Promise<void> {
  try {
    const body: Record<string, unknown> = req.body && typeof req.body === 'object' ? req.body : {};
    const { phone, countryIso, referralCode, pricingConfigurationId, pricingSessionToken } = body as any;

    // Every field is checked for type, length and shape BEFORE anything is looked up or stored — a
    // non-string, a malformed email or a weak password is a clear 400 (with the field to point at),
    // never a 500 from the database layer or an object that MongoDB would read as a query.
    const account = validateAccount(body);
    if (account.error !== undefined) {
      res.status(400).json({ message: account.error, field: account.field });
      return;
    }
    const { name, jobTitle, email, password } = account.value;

    const phoneCheck = validatePhone(countryIso, phone, { strict: true });
    if (!phoneCheck.valid) {
      res.status(400).json({ message: phoneCheck.message, field: 'phone' });
      return;
    }

    // One answer whether the email belongs to a workspace owner or an invited team member. A member's
    // email can't also become an owner account: login looks owners up first, so it would silently take
    // over (and lock out) the member's login.
    const [existing, existingMember] = await Promise.all([
      User.findOne({ email }).select('_id'),
      TeamMember.findOne({ email, isDeleted: { $ne: true } }).select('_id'),
    ]);
    if (existing || existingMember) {
      res.status(409).json({ message: 'An account with this email already exists', field: 'email' });
      return;
    }

    // Optional affiliate referral code. Checked now so a typo is caught before
    // the account exists. If the partner service is unreachable the code is
    // kept anyway and checked again when the signup is attributed (after
    // email verification) — registration never fails because of it.
    let referral: IUser['referral'] | undefined;
    if (normalizeReferralCode(referralCode)) {
      const check = await checkReferralCode(referralCode, email);
      if (check.status === 'invalid') {
        res.status(400).json({ message: check.message, field: 'referralCode', reason: publicReason(check.reason) });
        return;
      }
      referral = { code: check.referralCode, status: 'pending', attempts: 0 };
    }

    const user = await User.create({
      name, jobTitle, email, password,
      termsAcceptedAt: new Date(), // the box was ticked (validateAccount refuses the request otherwise)
      phone: phoneCheck.formatted,
      phoneCountryIso: String(countryIso).toUpperCase(),
      referral,
    });

    // Real, per-user, time-limited OTP (see utils/otp.ts) — replaces the old
    // hardcoded 123456. See issueOtp() for the shared generate/store/send
    // logic (also used by forgotPassword() and resendOtp()).
    await issueOtp(user, 'verify-email');

    // Every new workspace gets a default "Earned Leave" type — accrues monthly
    // and is the target of automatic absence / short-hours deductions.
    await ensureEarnedLeaveType(String(user._id));

    // Every new workspace also gets a starting point of contact — a random
    // active Account Manager, assigned exactly the way a SuperAdmin's manual
    // assignment works (same field, same introduction notification). Never
    // blocks or fails registration — if it errors, or there are simply no
    // active managers yet, the workspace just stays unassigned until someone
    // assigns one manually from the admin console.
    try {
      await autoAssignRandomAccountManager(String(user._id));
    } catch (err) {
      console.error('[register] auto-assign account manager failed', err);
    }

    // Came from the public pricing calculator? Bind that configuration to the new workspace
    // (best-effort — signup never fails because of it; it can be claimed again after login).
    let pricingConfiguration: string | undefined;
    if (pricingConfigurationId && pricingSessionToken) {
      try {
        const { claimConfiguration } = await import('../services/payments/pricingConfigurations');
        const cfg = await claimConfiguration(pricingConfigurationId, pricingSessionToken, String(user._id));
        pricingConfiguration = String(cfg._id);
      } catch (err) {
        console.warn('[register] pricing configuration not claimed', (err as Error).message);
      }
    }

    res.status(201).json({
      message: 'Account created. Check your email for the verification code.',
      userId: user._id,
      ...(pricingConfiguration ? { pricingConfigurationId: pricingConfiguration } : {}),
    });
  } catch (err: any) {
    // Two sign-ups with the same email at the same moment both pass the check above; the unique index stops the second one.
    if (err?.code === 11000 && err?.keyPattern?.email) {
      res.status(409).json({ message: 'An account with this email already exists', field: 'email' });
      return;
    }
    console.error('[register]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/verify-otp
export async function verifyOtp(req: Request, res: Response): Promise<void> {
  try {
    const { email, otp } = req.body ?? {};

    if (!email || !otp) {
      res.status(400).json({ message: 'email and otp are required' });
      return;
    }
    // Only a plain string email and a 6-digit code are worth a lookup (anything else can't match).
    if (typeof email !== 'string' || typeof otp !== 'string' || !/^\d{6}$/.test(otp.trim())) {
      res.status(400).json({ message: 'Enter the 6-digit code we emailed you' });
      return;
    }

    // One answer for every failure — unknown email, wrong or expired code, too
    // many tries — so nothing here reveals whether an account exists. The
    // attempt is counted atomically before the compare (see otpService).
    const user = await consumeOtpAttempt(email, 'verify-email', otp);
    if (!user) {
      res.status(400).json({ message: 'Invalid or expired verification code. After several wrong tries, request a new code.' });
      return;
    }

    user.isVerified = true;
    user.otp = undefined; // single-use — clear once consumed
    await user.save();

    // Start the card-less free trial HERE, on the server, the moment the account is real. Relying on the
    // browser (last sign-up screen) left everyone who skipped it on Free. Idempotent; never blocks verification.
    await ensureSignupTrial(user._id as any);
    invalidateEntitlements(user._id as any);

    // Email is now verified, so this counts as a real signup for the
    // referring affiliate. Fire-and-forget: never delays or fails
    // verification. If it doesn't succeed, jobs/referralAttributionRetry.ts
    // picks it up.
    if (user.referral?.code) void attributeReferralForUser(String(user._id));

    // First "logged in" moment for real — send the welcome email now, not at
    // register(), since this is when the account is actually confirmed.
    // Best-effort: a failed send shouldn't block verification from completing.
    let welcomeSent = false;
    try {
      welcomeSent = await sendWelcomeEmail(user.email, user.name);
    } catch (err) {
      console.error('[verify-otp] failed to send welcome email', err);
    }
    // Registration may have already auto-assigned an Account Manager (random
    // pick — see autoAssignRandomAccountManager in controllers/accountManager.ts).
    // This is the user's actual first "logged in" moment (the front end sets
    // Redux auth state straight from this response), so it needs the same
    // accountManager population login()/getMe() already have — otherwise the
    // one-time introduction popup has nothing to show on this first session.
    await user.populate('accountManagerId', 'name designation email phone description avatarKey');
    if (welcomeSent && user.accountManagerId) {
      try {
        await queueSignupAccountManagerIntroduction(user._id, user.accountManagerId._id);
      } catch (err) {
        console.error('[verify-otp] failed to queue account manager introduction', err);
      }
    }

    const token = signToken(user._id as unknown as string);

    res.json({
      message: 'Email verified successfully',
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        isVerified: user.isVerified,
        onboardingComplete: user.onboardingComplete,
        accountManager: await withResolvedManagerAvatar(user.accountManagerId),
      },
    });
  } catch (err) {
    console.error('[verify-otp]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/resend-otp
export async function resendOtp(req: Request, res: Response): Promise<void> {
  try {
    const { email, purpose } = req.body ?? {};

    if (!email || !purpose) {
      res.status(400).json({ message: 'email and purpose are required' });
      return;
    }

    if (purpose !== 'verify-email' && purpose !== 'reset-password') {
      res.status(400).json({ message: "purpose must be 'verify-email' or 'reset-password'" });
      return;
    }

    const user = typeof email === 'string' ? await User.findOne({ email }) : null;

    if (purpose === 'verify-email') {
      // Same non-enumeration guarantee as reset-password: the answer is
      // identical whether the account is unknown, already verified, in its
      // resend cooldown, or really was sent a code.
      if (user && !user.isVerified && !withinResendCooldown(user, 'verify-email')) {
        await issueOtp(user, 'verify-email');
      }
      res.json({ message: 'If that account is awaiting verification, a new code has been sent. Check your email.', retryAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS });
      return;
    }

    // purpose === 'reset-password' — identical response whether or not the
    // account exists (or the cooldown applied).
    if (user) {
      const slot = resetPurposeFor(user);
      if (!withinResendCooldown(user, slot)) await issueOtp(user, slot);
    }

    res.json({ message: 'If an account with that email exists, a new reset code has been sent.', retryAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS });
  } catch (err) {
    console.error('[resend-otp]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/profile/company
export async function saveCompany(req: Request, res: Response): Promise<void> {
  try {
    // What the account already has stored: an older value (from before the lists existed) may be saved again unchanged.
    const before = await User.findById((req as any).workspaceId).select('company').lean();
    const checked = validateCompany(req.body && typeof req.body === 'object' ? req.body : {}, before?.company ?? {});
    if (checked.error !== undefined) {
      res.status(400).json({ message: checked.error, field: checked.field });
      return;
    }

    const user = await User.findByIdAndUpdate(
      (req as any).workspaceId,
      { company: checked.value },
      { returnDocument: 'after' },
    );

    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    // Give the referring affiliate the real company name (attribution ran at
    // email verification with a placeholder). Best-effort, non-blocking.
    if (user.referral?.code) void refreshReferralAfterCompanyStep(String(user._id));

    res.json({ message: 'Company details saved', company: user.company });
  } catch (err) {
    console.error('[profile/company]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/profile/modules
// Step 4 — the workspace picks which of the 5 registration-time module
// categories (see config/registrationModules.ts — a display-only catalog,
// entirely separate from the `Module` collection that backs Team
// permissions, which is left untouched) it's interested in. Sits between
// Company (Step 3) and Business/Legal (Step 5, the step that flips
// onboardingComplete) — module choice is a plain informational record, not a
// gate, so it never touches onboardingComplete itself.
export async function saveModules(req: Request, res: Response): Promise<void> {
  try {
    const { selectedModules } = req.body ?? {};

    if (!Array.isArray(selectedModules) || selectedModules.length === 0) {
      res.status(400).json({ message: 'selectedModules must be a non-empty array of module keys' });
      return;
    }

    const uniqueKeys = [...new Set(selectedModules)];
    const invalid = uniqueKeys.filter((k) => !REGISTRATION_MODULE_KEYS.includes(k as string));

    if (invalid.length) {
      res.status(400).json({ message: `Unknown module key(s): ${invalid.join(', ')}` });
      return;
    }

    const user = await User.findByIdAndUpdate(
      (req as any).workspaceId,
      { selectedModules: uniqueKeys },
      { returnDocument: 'after' },
    );

    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    // Deliberately write-only: this is stored purely as a backend record of
    // what was picked at signup — it's never echoed back here, from getMe,
    // or from login, so it stays invisible to the client after this step.
    res.json({ message: 'Module selection saved' });
  } catch (err) {
    console.error('[profile/modules]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/auth/settings/currency
export async function updateCurrency(req: Request, res: Response): Promise<void> {
  try {
    const { currency } = req.body ?? {};

    if (!currency) {
      res.status(400).json({ message: 'currency is required' });
      return;
    }

    if (!CURRENCIES.includes(currency)) {
      res.status(400).json({ message: `currency must be one of: ${CURRENCIES.join(', ')}` });
      return;
    }

    const user = await User.findByIdAndUpdate(
      (req as any).workspaceId,
      { currency },
      { returnDocument: 'after' },
    );

    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    res.json({ message: 'Currency updated', currency: user.currency });
  } catch (err) {
    console.error('[settings/currency]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/auth/settings/lead-automation — both lead switches, read from the workspace.
export async function getLeadAutomation(req: Request, res: Response): Promise<void> {
  try {
    const workspace: any = await User.findById((req as any).workspaceId).select('leadAutoAssign leadAutoConvert').lean();
    if (!workspace) { res.status(404).json({ message: 'User not found' }); return; }
    // Who would receive leads right now, so the settings page can warn when nobody can.
    const managers = (await getEligibleAssignees(String((req as any).workspaceId))).map((m) => m.name);
    res.json({ autoConvert: !!workspace.leadAutoConvert?.enabled, autoAssign: !!workspace.leadAutoAssign?.enabled, managers });
  } catch (err) {
    console.error('[settings/lead-automation]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/auth/settings/lead-auto-convert
export async function updateLeadAutoConvert(req: Request, res: Response): Promise<void> {
  try {
    const { enabled } = req.body ?? {};
    if (typeof enabled !== 'boolean') { res.status(400).json({ message: 'enabled must be a boolean' }); return; }
    const user = await User.findByIdAndUpdate(
      (req as any).workspaceId,
      { 'leadAutoConvert.enabled': enabled },
      { returnDocument: 'after' },
    );
    if (!user) { res.status(404).json({ message: 'User not found' }); return; }
    res.json({ message: 'Auto-convert updated', autoConvert: enabled });
  } catch (err) {
    console.error('[settings/lead-auto-convert]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/auth/settings/lead-auto-assign
export async function updateLeadAutoAssign(req: Request, res: Response): Promise<void> {
  try {
    const { enabled } = req.body ?? {};

    if (typeof enabled !== 'boolean') {
      res.status(400).json({ message: 'enabled must be a boolean' });
      return;
    }

    const user = await User.findByIdAndUpdate(
      (req as any).workspaceId,
      { 'leadAutoAssign.enabled': enabled },
      { returnDocument: 'after' },
    );

    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    res.json({ message: 'Lead auto-assign updated', leadAutoAssign: user.leadAutoAssign });
  } catch (err) {
    console.error('[settings/lead-auto-assign]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Shared: build the effective attendanceSettings response ─────────────────
// "Weekly required hours" and "weekly off days" aren't stored on User — they're
// derived from attendanceSettings + the workspace's default Shift.workDays.
// Used by both getMe and updateAttendanceSettings so the shape stays identical.
async function buildAttendanceSettingsResponse(user: IUser) {
  const weeklyOffDays = await getWorkspaceWeeklyOffDays(String(user._id));
  const workingDays   = [0, 1, 2, 3, 4, 5, 6].filter((d) => !weeklyOffDays.includes(d));

  return {
    dailyRequiredHours:  user.attendanceSettings.dailyRequiredHours,
    minimumPresentHours: user.attendanceSettings.minimumPresentHours,
    minimumHalfDayHours: user.attendanceSettings.minimumHalfDayHours,
    weeklyRequiredHours: user.attendanceSettings.dailyRequiredHours * workingDays.length,
    workingDays,
    weeklyOffDays,
  };
}

// PUT /api/auth/settings/attendance
export async function updateAttendanceSettings(req: Request, res: Response): Promise<void> {
  try {
    const ownerId = (req as any).userId;
    const { dailyRequiredHours, minimumPresentHours, minimumHalfDayHours, weeklyOffDays } = req.body ?? {};

    const user = await User.findById(ownerId);
    if (!user) { res.status(404).json({ message: 'User not found' }); return; }

    const next = {
      dailyRequiredHours:  dailyRequiredHours  ?? user.attendanceSettings.dailyRequiredHours,
      minimumPresentHours: minimumPresentHours ?? user.attendanceSettings.minimumPresentHours,
      minimumHalfDayHours: minimumHalfDayHours ?? user.attendanceSettings.minimumHalfDayHours,
    };

    for (const [key, val] of Object.entries(next)) {
      if (typeof val !== 'number' || Number.isNaN(val) || val < 1 || val > 24) {
        res.status(400).json({ message: `${key} must be a number between 1 and 24` });
        return;
      }
    }
    if (!(next.minimumHalfDayHours < next.minimumPresentHours && next.minimumPresentHours <= next.dailyRequiredHours)) {
      res.status(400).json({
        message: 'minimumHalfDayHours must be less than minimumPresentHours, which must be less than or equal to dailyRequiredHours',
      });
      return;
    }

    if (weeklyOffDays !== undefined) {
      if (
        !Array.isArray(weeklyOffDays) ||
        weeklyOffDays.some((d: any) => !Number.isInteger(d) || d < 0 || d > 6)
      ) {
        res.status(400).json({ message: 'weeklyOffDays must be an array of integers 0-6 (0=Sunday … 6=Saturday)' });
        return;
      }
      const uniqueOff = [...new Set(weeklyOffDays)] as number[];
      if (uniqueOff.length >= 7) {
        res.status(400).json({ message: 'At least one working day must remain — weeklyOffDays cannot include all 7 days' });
        return;
      }

      const workDays = [0, 1, 2, 3, 4, 5, 6].filter((d) => !uniqueOff.includes(d));
      const defaultShift = await ensureDefaultShift(ownerId);
      defaultShift.workDays = workDays;
      await defaultShift.save();
    }

    user.attendanceSettings = next as any;
    await user.save();

    res.json({
      message: 'Attendance settings updated',
      attendanceSettings: await buildAttendanceSettingsResponse(user),
    });
  } catch (err: any) {
    console.error('[settings/attendance]', err);
    res.status(500).json({ message: err.message ?? 'Server error' });
  }
}

// POST /api/auth/profile/business
// Step 5 (final) — legal/billing details. Completes onboarding.
export async function saveBusiness(req: Request, res: Response): Promise<void> {
  try {
    const before = await User.findById((req as any).workspaceId).select('business').lean();
    const checked = validateBusiness(req.body && typeof req.body === 'object' ? req.body : {}, before?.business ?? {});
    if (checked.error !== undefined) {
      res.status(400).json({ message: checked.error, field: checked.field });
      return;
    }

    const user = await User.findByIdAndUpdate(
      (req as any).workspaceId,
      {
        business: checked.value,
        onboardingComplete: true,
      },
      { returnDocument: 'after' },
    );

    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    res.json({
      message: 'Onboarding complete!',
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        onboardingComplete: user.onboardingComplete,
      },
    });
  } catch (err) {
    console.error('[profile/business]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/referral-code/validate  { code, email? }
// Live check for the "Referral code" field on the registration page. Proxies
// to the partner service so its internal secret never reaches the browser.
// Always 200 — an unknown code is a normal answer. valid: null means the
// partner service couldn't be reached; the form should let the person
// continue (the code is checked again at signup).
export async function validateReferralCode(req: Request, res: Response): Promise<void> {
  try {
    const { code, email } = req.body || {};
    const check = await checkReferralCode(code, typeof email === 'string' ? email : undefined);
    if (check.status === 'valid') {
      res.json({ valid: true, referralCode: check.referralCode, displayName: check.displayName, message: `Referred by ${check.displayName}` });
    } else if (check.status === 'invalid') {
      res.json({ valid: false, referralCode: check.referralCode, reason: publicReason(check.reason), message: check.message });
    } else {
      res.json({
        valid: null,
        referralCode: check.referralCode,
        message: "We couldn't check this code right now. You can still continue; we'll verify it after you sign up.",
      });
    }
  } catch (err) {
    console.error('[referral-code/validate]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/login
export async function login(req: Request, res: Response): Promise<void> {
  try {
    const { email, password } = req.body ?? {};

    if (!email || !password) {
      res.status(400).json({ message: 'email and password are required' });
      return;
    }
    // Only plain strings go into the lookups below. An object such as { "$ne": "" } would
    // otherwise be read by MongoDB as a query operator, and bcrypt throws on a non-string.
    if (typeof email !== 'string' || typeof password !== 'string') {
      res.status(400).json({ message: 'email and password must be text' });
      return;
    }

    // --- Owner / admin user login ---
    const user = await User.findOne({ email })
      .select('+password')
      .populate('accountManagerId', 'name designation email phone description avatarKey');
    if (user) {
      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        res.status(401).json({ message: 'Invalid email or password' });
        return;
      }

      if (user.suspendedAt) {
        res.status(403).json(SUSPENDED_BODY);
        return;
      }
      // Trial or plan ended: only one person at a time.
      if (!(await mayUseWorkspace(user._id, holderKey('owner', user._id)))) {
        res.status(403).json(SINGLE_SESSION_BODY);
        return;
      }

      if (!user.isVerified) {
        // Password was right but the email was never verified (D-04): send a fresh code (cooldown applies) and
        // tell the app to open the verification step, instead of leaving the user stuck on an error.
        try {
          if (!withinResendCooldown(user, 'verify-email')) await issueOtp(user, 'verify-email');
        } catch (e) { console.error('[login] could not re-send verification code', e); }
        res.status(403).json({ code: 'EMAIL_NOT_VERIFIED', email: user.email, message: 'Please verify your email before logging in. We have sent you a new code.' });
        return;
      }

      // Backfill: verified owners who never got a trial (they skipped the last sign-up screen, or signed up before this fix).
      // Off unless TRIAL_BACKFILL_ON_LOGIN=true, because it hands a trial to every old Free workspace that never had one.
      if (String(process.env.TRIAL_BACKFILL_ON_LOGIN || '').toLowerCase() === 'true' && !user.billing?.trialUsedAt) {
        await ensureSignupTrial(user._id as any);
        invalidateEntitlements(user._id as any);
      }

      const token = signToken(user._id as unknown as string, { accountType: 'owner' });

      res.json({
        message: 'Login successful',
        token,
        user: {
          id: user._id,
          name: user.name,
          email: user.email,
          accountType: 'owner',
          isVerified: user.isVerified,
          onboardingComplete: user.onboardingComplete,
          companyName: user.company?.name || '',
          accountManager: await withResolvedManagerAvatar(user.accountManagerId),
        },
      });
      return;
    }

    // --- Invited team member login ---
    const member = await TeamMember.findOne({ email, credentialType: 'password', isDeleted: { $ne: true } }).populate('role', 'name description accessLevel');
    if (!member || !member.tempPassword) {
      // Spend the same time a real check would, so an unknown email isn't
      // distinguishable from a wrong password by how fast the answer comes.
      await bcrypt.compare(String(password), DUMMY_PASSWORD_HASH);
      res.status(401).json({ message: 'Invalid email or password' });
      return;
    }

    const isMatch = await bcrypt.compare(password, member.tempPassword);
    if (!isMatch) {
      res.status(401).json({ message: 'Invalid email or password' });
      return;
    }

    if (member.status === 'suspended') {
      res.status(403).json({ message: 'Your access has been suspended. Contact your workspace admin.' });
      return;
    }
    if (member.status === 'archived') {
      res.status(403).json({ message: 'This account has been archived.' });
      return;
    }
    if (await isWorkspaceSuspended(member.invitedBy)) {
      res.status(403).json(SUSPENDED_BODY);
      return;
    }

    if (member.passwordChangeRequired && member.accessExpiresAt && member.accessExpiresAt <= new Date()) {
      res.status(403).json({message:'Temporary password expired. Ask HR to reset login access.'});return;
    }
    if (!(await mayUseWorkspace(member.invitedBy, holderKey('member', member._id)))) {
      res.status(403).json(SINGLE_SESSION_BODY);
      return;
    }
    // Plan seats (no-op until ENFORCE_PLAN_LIMITS=true).
    const seat = await memberHasSeat(member.invitedBy as any, member._id as any);
    if (!seat.ok) {
      res.status(403).json({
        code: seat.state === 'expired' ? 'SUBSCRIPTION_EXPIRED' : 'SEAT_LIMIT_REACHED',
        message: seat.state === 'expired'
          ? "Your workspace's plan has expired. Ask your workspace owner to renew it."
          : "Your workspace's plan doesn't include a seat for you right now. Ask your workspace owner to upgrade.",
      });
      return;
    }

    // Activate on first login (status pending → active)
    if (member.status === 'pending' && !member.passwordChangeRequired) {
      member.status = 'active';
      await member.save();
      // Safety net: make sure they hold a balance for every leave type the
      // moment they become active (types may have been added while pending).
      await ensureBalancesForMember(String(member.invitedBy), String(member._id))
        .catch((err) => console.error('[auth/login] ensure leave balances failed:', err));
    }

    const token = signToken(
      member._id as unknown as string,
      { accountType: 'member', role: (member.role as any)._id, invitedBy: member.invitedBy, accessVersion: member.accessVersion||0 },
    );

    // Account Manager lives on the workspace owner's User doc — members share
    // their owner's assignment (see User.accountManagerId, and the same
    // resolution in getMe above).
    const owner = await User.findById(member.invitedBy)
      .select('accountManagerId company')
      .populate('accountManagerId', 'name designation email phone description avatarKey');

    res.json({
      message: 'Login successful',
      token,
      user: {
        id: member._id,
        name: member.name,
        email: member.email,
        accountType: 'member',
        role: member.role,
        firstLogin: member.firstLogin,
        permissions: member.permissions,
        isEmployee: member.isEmployee === true,
        companyName: owner?.company?.name || '',
        accountManager: await withResolvedManagerAvatar(owner?.accountManagerId),
      },
    });
  } catch (err) {
    console.error('[login]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/auth/me
export async function getMe(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType } = req as any;

    // Team member path
    if (accountType === 'member') {
      const member = await TeamMember.findById(userId).select('-tempPassword').populate('role', 'name description accessLevel');
      if (!member) {
        res.status(404).json({ message: 'Member not found' });
        return;
      }
      // Account Manager lives on the workspace owner's User doc, not on the
      // member — members share their owner's assignment (see User.accountManagerId).
      const owner = await User.findById(member.invitedBy)
        .select('accountManagerId company')
        .populate('accountManagerId', 'name designation email phone description avatarKey');

      res.json({
        user: {
          id: member._id,
          name: member.name,
          email: member.email,
          accountType: 'member',
          role: member.role,
          firstLogin: member.firstLogin,
          permissions: member.permissions,
          isEmployee: member.isEmployee === true,
          status: member.status,
          companyName: owner?.company?.name || '',
          accountManager: await withResolvedManagerAvatar(owner?.accountManagerId),
        },
      });
      return;
    }

    // Owner path
    const user = await User.findById(userId)
      .select('-password')
      .populate('accountManagerId', 'name designation email phone description avatarKey');
    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    res.json({
      user: {
        id: user._id,
        name: user.name,
        jobTitle: user.jobTitle,
        email: user.email,
        phone: user.phone,
        accountType: 'owner',
        billing: user.billing || { plan: 'free' },
        isVerified: user.isVerified,
        onboardingComplete: user.onboardingComplete,
        currency: user.currency,
        leadAutoAssign: user.leadAutoAssign,
        wfhSettings: user.wfhSettings,
        attendanceSettings: await buildAttendanceSettingsResponse(user),
        company: user.company,
        companyName: user.company?.name || '',
        // selectedModules is intentionally NOT returned here — it's a
        // write-only record captured during registration (see saveModules),
        // never surfaced back to the client on login/getMe.
        business: user.business,
        accountManager: await withResolvedManagerAvatar(user.accountManagerId),
      },
    });
  } catch (err) {
    console.error('[me]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/forgot-password
export async function forgotPassword(req: Request, res: Response): Promise<void> {
  try {
    const { email } = req.body ?? {};

    if (!email) {
      res.status(400).json({ message: 'email is required' });
      return;
    }

    // Same response either way, whether or not the account exists — never
    // leak that via timing or message differences. Sending is best-effort;
    // a failed send still returns the generic message (it must — the failure
    // would otherwise reveal the account's existence).
    const user = typeof email === 'string' ? await User.findOne({ email }) : null;
    if (user) {
      const slot = resetPurposeFor(user);
      if (!withinResendCooldown(user, slot)) await issueOtp(user, slot);
    }

    // Invited team members have no OTP slot: they get a single-use reset LINK (at most one a minute). Asking for it
    // changes nothing about their account — the password and sessions only change when the link is used — so nobody
    // can lock a colleague out just by knowing their email (D-12). Same generic answer either way.
    if (!user && typeof email === 'string') {
      try {
        const member: any = await TeamMember.findOne({ email: email.trim().toLowerCase(), isDeleted: { $ne: true }, status: { $in: ['pending', 'active'] } }).select('+resetTokenHash');
        if (member) await issueMemberResetLink(member);
      } catch (e) { console.error('[forgot-password] member reset link failed', e); }
    }

    res.json({
      message: 'If an account with that email exists, we have sent instructions to reset the password. Check your email.',
      retryAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    });
  } catch (err) {
    console.error('[forgot-password]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/reset-password
export async function resetPassword(req: Request, res: Response): Promise<void> {
  try {
    const { email, otp, newPassword } = req.body ?? {};

    if (!email || !otp || !newPassword) {
      res.status(400).json({ message: 'email, otp and newPassword are required' });
      return;
    }
    // The same password rules as sign-up, so a reset can't set one that registration would refuse.
    const strong = checkPassword(newPassword, 'newPassword', 'New password');
    if (strong.error !== undefined) {
      res.status(400).json({ message: strong.error, field: strong.field });
      return;
    }

    // Unknown email, wrong/expired code and too many tries all look the same —
    // and the attempt is counted atomically before the compare (otpService).
    const user = await consumeOtpAttempt(email, 'reset-password', otp, { acceptVerifyCodeIfUnverified: true });
    if (!user) {
      res.status(400).json({ message: 'Invalid or expired reset code. After several wrong tries, request a new code.' });
      return;
    }
    // Match login()'s behavior: an account that never completed email
    // verification isn't a real, usable account yet — letting Forgot
    // Password "succeed" on it would just set a password nobody can
    // actually log in with (login() itself blocks unverified users with
    // the same message), which reads as a false success to the user.
    // Entering the emailed reset code proves the person controls this mailbox, which is exactly what email
    // verification checks — so an account stuck unverified is verified here instead of being locked out (D-04).
    const justVerified = !user.isVerified;
    if (justVerified) user.isVerified = true;

    user.password = newPassword; // pre-save hook hashes it
    user.passwordChangedAt = new Date(); // signs out every session issued before the reset (D-06)
    user.otp = undefined; // single-use — clear once consumed
    await user.save();
    if (justVerified && user.referral?.code) void attributeReferralForUser(String(user._id));

    res.json({ message: 'Password reset successfully. You can now log in.' });
  } catch (err) {
    console.error('[reset-password]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/logout — end THIS session on the server: the token being used stops working everywhere (D-07)
export async function logout(req: Request, res: Response): Promise<void> {
  try {
    const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
    const decoded: any = token ? jwt.decode(token) : null;
    if (token) await revokeToken(token, typeof decoded?.exp === 'number' ? decoded.exp : undefined);
    // Give the one-person-at-a-time place back, so the next person can sign in at once.
    if (decoded?.id && decoded.accountType !== 'superadmin' && decoded.accountType !== 'staff') await releaseSlot(decoded.accountType === 'member' ? decoded.invitedBy : decoded.id, holderKey(decoded.accountType, decoded.id));
    res.json({ message: 'Signed out' });
  } catch (err) {
    console.error('[logout]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/logout-all — end every session of this account (server-side, unlike the normal client-side logout)
export async function logoutAll(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType } = req as any;
    if (accountType === 'member') {
      await TeamMember.updateOne({ _id: userId }, { $inc: { accessVersion: 1 } });
    } else {
      await User.updateOne({ _id: userId }, { $set: { passwordChangedAt: new Date() } });
    }
    res.json({ message: 'Signed out of all devices' });
  } catch (err) {
    console.error('[logout-all]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/auth/change-password
export async function changePassword(req: Request, res: Response): Promise<void> {
  try {
    const { currentPassword, newPassword } = req.body ?? {};
    const { userId, accountType } = req as any;

    if (!currentPassword || !newPassword) {
      res.status(400).json({ message: 'currentPassword and newPassword are required' });
      return;
    }

    if (typeof currentPassword !== 'string') {
      res.status(400).json({ message: 'currentPassword must be text', field: 'currentPassword' });
      return;
    }
    if (currentPassword === newPassword) {
      res.status(400).json({ message: 'New password must differ from current password' });
      return;
    }
    const strong = checkPassword(newPassword, 'newPassword', 'New password');
    if (strong.error !== undefined) {
      res.status(400).json({ message: strong.error, field: strong.field });
      return;
    }

    // --- Team member password change ---
    if (accountType === 'member') {
      const member = await TeamMember.findById(userId);
      if (!member || !member.tempPassword) {
        res.status(404).json({ message: 'Member not found' });
        return;
      }

      const isMatch = await bcrypt.compare(currentPassword, member.tempPassword);
      if (!isMatch) {
        res.status(401).json({ code: 'INCORRECT_CURRENT_PASSWORD', message: 'Current password is incorrect' });
        return;
      }

      if(member.accessIssuedAt){
        const changed=await TeamMember.findOneAndUpdate({_id:member._id,accessVersion:member.accessVersion,tempPassword:member.tempPassword,status:{$in:['pending','active']},...(member.passwordChangeRequired?{accessExpiresAt:{$gt:new Date()}}:{})},{$set:{tempPassword:await bcrypt.hash(newPassword,10),firstLogin:false,passwordChangeRequired:false,setupTokenHash:null,accessExpiresAt:null,status:'active'},$inc:{accessVersion:1}},{returnDocument:'after'});
        if(!changed){res.status(409).json({message:'Account access changed. Log in again before changing your password.'});return;}
        if (member.passwordChangeRequired) await recordEmployeeActivation(changed, 'password');
        res.json({message:'Password changed successfully',firstLogin:false,token:memberToken(changed)});return;
      }
      member.tempPassword = newPassword; // pre-save hook hashes it
      member.firstLogin = false;
      const requiredAccessSetup=member.passwordChangeRequired;
      member.passwordChangeRequired=false;member.setupTokenHash=null;member.accessExpiresAt=null;
      member.accessVersion = Number(member.accessVersion || 0) + 1; // other sessions end (D-06)
      // Activate account on first password change if still pending
      const wasPending = member.status === 'pending';
      if (wasPending) {
        member.status = 'active';
      }
      await member.save();
      if (requiredAccessSetup) await recordEmployeeActivation(member, 'password');
      if (wasPending) {
        await ensureBalancesForMember(String(member.invitedBy), String(member._id))
          .catch((err) => console.error('[auth/change-password] ensure leave balances failed:', err));
      }

      res.json({ message: 'Password changed successfully', firstLogin: false, token: memberToken(member) });
      return;
    }

    // --- Owner password change ---
    const user = await User.findById(userId).select('+password');
    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      res.status(401).json({ code: 'INCORRECT_CURRENT_PASSWORD', message: 'Current password is incorrect' });
      return;
    }

    user.password = newPassword; // pre-save hook hashes it
    user.passwordChangedAt = new Date(); // other sessions end; this one continues on the fresh token below (D-06)
    await user.save();

    res.json({ message: 'Password changed successfully', token: signToken(String(user._id), { accountType: 'owner' }) });
  } catch (err) {
    console.error('[change-password]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
// POST /api/auth/referral-click
// { code, visitorId?, landingPage?, referrer?, utm?: { source, medium, campaign, term, content } }
// Called once by the CRM frontend's /register/:code landing page (the link
// affiliates share). Forwards the visit to the partner service so it is
// counted like a /r/:code click. Always 200 and never slow for the visitor:
// { tracked, visitorId? } — the frontend stores visitorId to recognise the
// same visitor next time.
export async function trackReferralClick(req: Request, res: Response): Promise<void> {
  try {
    const b = (req.body || {}) as Record<string, unknown>;
    const str = (v: unknown, max = 500) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
    const utmIn = (b.utm && typeof b.utm === 'object' ? b.utm : {}) as Record<string, unknown>;
    const result = await forwardReferralClick({
      code: str(b.code, 32) || '',
      visitorId: str(b.visitorId, 64),
      landingPage: str(b.landingPage, 200),
      referrerUrl: str(b.referrer),
      userAgent: str(req.get('user-agent')),
      utm: {
        source: str(utmIn.source, 100),
        medium: str(utmIn.medium, 100),
        campaign: str(utmIn.campaign, 100),
        term: str(utmIn.term, 100),
        content: str(utmIn.content, 100),
      },
    });
    res.json(result);
  } catch (err) {
    console.error('[referral-click]', err);
    res.json({ tracked: false });
  }
}