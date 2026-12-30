import mongoose, { Document, Schema } from 'mongoose';
import bcrypt from 'bcryptjs';
import { PLAN_TIERS, PlanTier, BILLING_CURRENCIES, BillingCurrency } from '../config/plans';

// Workspace currency — admin picks one; defaults to INR.
export const CURRENCIES = [
  'INR', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'SGD', 'AED', 'JPY', 'CNY',
] as const;
export type Currency = typeof CURRENCIES[number];

export const REFERRAL_STATUSES = ['pending', 'attributed', 'not_attributed', 'failed'] as const;
export type ReferralStatus = typeof REFERRAL_STATUSES[number];

// Plan tiers live in config/plans.ts (one type shared with utils/quotas.ts).
export { PLAN_TIERS };
export type { PlanTier };

export interface IUser extends Document {
  // Personal
  name: string;
  jobTitle: string;
  /** When the person ticked "I agree to the Terms of Service & Privacy Policy" at sign-up. */
  termsAcceptedAt?: Date;
  email: string;
  password: string;
  phone?: string;
  // ISO code (e.g. 'IN') of the country picked for `phone` at signup/profile edit.
  // `phone` stores only the dial code + digits ("+91 98765..."), and several countries
  // share a dial code, so this keeps the flag shown on the Profile page exact.
  phoneCountryIso?: string;

  // Auth state
  isVerified: boolean;
  passwordChangedAt?: Date | null;
  /** Set by the SuperAdmin: the whole workspace (owner and every member) is locked out until it is cleared. */
  suspendedAt?: Date | null;
  suspendedReason?: string;
  suspendedBy?: string;
  onboardingComplete: boolean;

  // One-time code for email verification (register step 2) and forgot-password
  // reset — generated fresh per request, single-use, and time-limited (see
  // utils/otp.ts + controllers/auth.ts). null/undefined once consumed or unused.
  otp?: {
    /** HMAC of the code (see utils/otp.ts hashOtp) — never the code itself. */
    code?: string;
    expiresAt?: Date;
    purpose?: 'verify-email' | 'reset-password';
    /** Wrong guesses so far against THIS code; it dies at OTP_MAX_ATTEMPTS. */
    attempts?: number;
    /** When the code was issued — drives the resend cooldown. */
    issuedAt?: Date;
  };

  // Workspace settings
  currency: Currency;

  // Lead auto-assignment (round robin across Manager-access team members
  // with leads:write permission — see leadAssignmentService). Off by default.
  leadAutoAssign: {
    enabled: boolean;
    lastAssignedMemberId?: mongoose.Types.ObjectId | null;
  };

  // Turn every form / appointment / popup submission into a lead (leadAutoConvert service).
  leadAutoConvert?: { enabled: boolean };

  // Work From Home — owner controls whether the workspace accepts WFH
  // requests at all, and the max days a member can request in one go.
  wfhSettings: {
    enabled: boolean;
    maxDaysPerRequest: number;
  };

  // Platform-assigned point of contact for this workspace — set only by a
  // SuperAdmin (see controllers/accountManager.ts). null until assigned.
  // Populated on GET /api/auth/me for both the owner and their team members
  // (they share one workspace) so the front end can show the "meet your
  // account manager" introduction popup.
  accountManagerId?: mongoose.Types.ObjectId | null;

  // Email notification settings — owner-only, per category (row) per channel.
  // Keys are category keys from config/emailNotifications.ts; only categories
  // the owner has explicitly changed are stored — anything missing falls back
  // to the catalog default. Locked categories are never stored (always on).
  // Shape is { email: boolean } so WhatsApp/SMS can be added as new keys later.
  emailNotificationSettings?: Map<string, { email?: boolean }>;

  // Attendance policy — workspace-wide, owner-editable via
  // PUT /api/auth/settings/attendance. "Weekly off" isn't stored here — it's
  // derived from (and edited through) the workspace's default Shift.workDays,
  // so there's one source of truth instead of two settings that can drift
  // apart. "Weekly required hours" is likewise derived (dailyRequiredHours x
  // working days), never stored. See utils/attendanceStatus.ts for how these
  // feed into Attendance.dayStatus and the Earned Leave deduction formula.
  attendanceSettings: {
    dailyRequiredHours: number;   // full day's worth of hours, e.g. 8
    minimumPresentHours: number;  // hours needed to count as a full 'present' day
    minimumHalfDayHours: number;  // hours needed to avoid being marked 'absent'
  };

  // Attendance geo-fencing (see utils/geofence.ts). Absent = both toggles off = attendance works as before.
  geofencing?: {
    officeEnabled: boolean;
    wfhEnabled: boolean;
    office?: { latitude: number; longitude: number; address?: string } | null; // main office
    officeRadiusMeters: number;
    wfhRadiusMeters: number;
    maxAccuracyMeters: number;
    maxLocationAgeSeconds: number;
    version: number;
    updatedAt?: Date;
    updatedBy?: mongoose.Types.ObjectId;
  };

  // Company (Step 3)
  company: {
    name?: string;
    website?: string;
    industry?: string;
    size?: string;
  };

  // Modules (Step 4) — the module keys (Module.key, see config/modules.ts)
  // the workspace picked on the registration "choose your modules" screen,
  // before the final Business/Legal step. Purely a workspace-level record of
  // intent/interest at signup time — it does not gate access by itself;
  // per-module permissions for invited team members are still governed
  // entirely by Role/TeamMember (see models/Role.ts), same as today.
  selectedModules: string[];

  // Business / Legal (Step 5)
  business: {
    legalEntity?: string;
    taxId?: string;
    country?: string;
    zip?: string;
    address?: string;
    city?: string;
    state?: string;
  };

  // Workspace subscription summary — a CACHE. Source of truth is
  // models/Subscription.ts; written only by services/payments/subscriptionService.ts.
  billing?: {
    plan: PlanTier;               // tier in effect right now ('free' when nothing live)
    status?: string;              // our Subscription.status
    subscriptionId?: string;      // our Subscription _id
    gateway?: string;
    interval?: string;
    trialEnd?: Date;
    currentPeriodEnd?: Date;
    graceEndsAt?: Date;
    cancelAtPeriodEnd?: boolean;
    trialUsedAt?: Date;           // one trial per workspace, ever
    // Legacy fields from the Razorpay-only Premium era (kept so old docs still load).
    planKey?: string;
    cancelAtCycleEnd?: boolean;
  };

  // Who KeywordsFly invoices (GST tax invoice buyer). Owner-edited via
  // PUT /api/billing/details, prefilled from `business`.
  billingDetails?: {
    legalName?: string;
    gstin?: string;
    address?: string;
    city?: string;
    state?: string;
    stateCode?: string;
    country?: string;
    postalCode?: string;
    email?: string;
    phone?: string;
  };

  // INR for Indian workspaces, USD for everyone else. Locked once the first
  // subscription exists (only the SuperAdmin can change it after that).
  billingCurrency?: BillingCurrency;

  // Affiliate referral (Cubigent Partner service). Set when the person typed
  // a referral code on the registration page. See services/affiliateService.ts.
  //   pending        — saved at register, not yet sent (waits for email verification)
  //   attributed     — the partner service locked this workspace to the partner
  //   not_attributed — the partner service declined (invalid code, self-referral, ...); final
  //   failed         — the partner service could not be reached; retried by jobs/referralAttributionRetry.ts
  referral?: {
    code?: string;
    status?: ReferralStatus;
    partnerCode?: string;
    reason?: string;
    /** Where the code was entered: at signup, or later when buying a plan (see purchaseReferralService). */
    entryPoint?: 'registration' | 'checkout';
    attempts?: number;
    lastAttemptAt?: Date;
    attributedAt?: Date;
  };

  comparePassword(candidate: string): Promise<boolean>;
}

const UserSchema = new Schema<IUser>(
  {
    name:      { type: String, required: true, trim: true },
    jobTitle:  { type: String, required: true, trim: true },
    termsAcceptedAt: { type: Date },
    email:     { type: String, required: true, unique: true, lowercase: true, trim: true },
    password:  { type: String, required: true, minlength: 8 },
    phone:     { type: String, trim: true },
    phoneCountryIso: { type: String, trim: true, uppercase: true },

    isVerified:         { type: Boolean, default: false },
    // Set on every password reset/change; tokens issued before it are refused (D-06).
    passwordChangedAt:  { type: Date, default: null },
    suspendedAt:        { type: Date, default: null },
    suspendedReason:    { type: String, default: '' },
    suspendedBy:        { type: String, default: '' },
    onboardingComplete: { type: Boolean, default: false },

    otp: {
      code:      { type: String, default: null },
      expiresAt: { type: Date, default: null },
      purpose:   { type: String, enum: ['verify-email', 'reset-password'], default: null },
      attempts:  { type: Number, default: 0 },
      issuedAt:  { type: Date, default: null },
    },

    currency: { type: String, enum: CURRENCIES, default: 'INR' },

    leadAutoConvert: {
      enabled: { type: Boolean, default: false },
    },

    leadAutoAssign: {
      enabled:              { type: Boolean, default: false },
      lastAssignedMemberId: { type: Schema.Types.ObjectId, ref: 'TeamMember', default: null },
    },

    wfhSettings: {
      enabled:           { type: Boolean, default: true },
      maxDaysPerRequest: { type: Number, default: 5, min: 1, max: 365 },
    },

    accountManagerId: { type: Schema.Types.ObjectId, ref: 'AccountManager', default: null },

    emailNotificationSettings: {
      type: Map,
      of: new Schema({ email: { type: Boolean } }, { _id: false }),
      default: undefined,
    },

    attendanceSettings: {
      dailyRequiredHours:  { type: Number, default: 8, min: 1, max: 24 },
      minimumPresentHours: { type: Number, default: 8, min: 1, max: 24 },
      minimumHalfDayHours: { type: Number, default: 4, min: 1, max: 24 },
    },

    geofencing: {
      type: new Schema({
        officeEnabled: { type: Boolean, default: false },
        wfhEnabled:    { type: Boolean, default: false },
        office: { type: new Schema({ latitude: Number, longitude: Number, address: String }, { _id: false }), default: null },
        officeRadiusMeters:    { type: Number, default: 100 },
        wfhRadiusMeters:       { type: Number, default: 100 },
        maxAccuracyMeters:     { type: Number, default: 150 },
        maxLocationAgeSeconds: { type: Number, default: 30 },
        version:   { type: Number, default: 0 },
        updatedAt: Date,
        updatedBy: Schema.Types.ObjectId,
      }, { _id: false }),
      default: undefined,
    },

    company: {
      name:     String,
      website:  String,
      industry: String,
      size:     String,
    },

    selectedModules: { type: [String], default: [] },

    business: {
      legalEntity: String,
      taxId:       String,
      country:     String,
      zip:         String,
      address:     String,
      city:        String,
      state:       String,
    },

    billing: {
      plan:              { type: String, default: 'free' },
      status:            String,
      subscriptionId:    String,
      gateway:           String,
      interval:          String,
      trialEnd:          Date,
      currentPeriodEnd:  Date,
      graceEndsAt:       Date,
      cancelAtPeriodEnd: { type: Boolean, default: false },
      trialUsedAt:       Date,
      planKey:           String,
      cancelAtCycleEnd:  Boolean,
    },

    billingDetails: {
      legalName:  { type: String, trim: true },
      gstin:      { type: String, trim: true, uppercase: true },
      address:    { type: String, trim: true },
      city:       { type: String, trim: true },
      state:      { type: String, trim: true },
      stateCode:  { type: String, trim: true },
      country:    { type: String, trim: true },
      postalCode: { type: String, trim: true },
      email:      { type: String, trim: true, lowercase: true },
      phone:      { type: String, trim: true },
    },

    billingCurrency: { type: String, enum: BILLING_CURRENCIES },

    referral: {
      code:          { type: String, uppercase: true, trim: true },
      status:        { type: String, enum: REFERRAL_STATUSES },
      partnerCode:   String,
      reason:        String,
      entryPoint:    { type: String, enum: ['registration', 'checkout'] },
      attempts:      { type: Number, default: 0 },
      lastAttemptAt: Date,
      attributedAt:  Date,
    },
  },
  { timestamps: true }
);

// Used by the referral retry job to find signups the partner service hasn't confirmed yet.
UserSchema.index({ 'referral.status': 1, 'referral.lastAttemptAt': 1 }, { sparse: true });

// Hash password before saving
UserSchema.pre('save', async function () {
  if (!this.isModified('password')) return;
  this.password = await bcrypt.hash(this.password, 12);
});

// Compare password helper
UserSchema.methods.comparePassword = function (candidate: string): Promise<boolean> {
  return bcrypt.compare(candidate, this.password);
};

export default mongoose.model<IUser>('User', UserSchema);