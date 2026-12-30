import { consumeEmployeeSetup } from '../services/employeeAccess';
import { Router } from 'express';
import { requireAuth, requireOwnerOrAdminAccess, requireOwner, requireWorkspaceUser } from '../middleware/auth';
import {
  register,
  verifyOtp,
  resendOtp,
  saveCompany,
  saveModules,
  saveBusiness,
  login,
  getMe,
  forgotPassword,
  logoutAll,
  logout,
  resetPassword,
  changePassword,
  updateCurrency,
  updateLeadAutoAssign,
  getLeadAutomation,
  updateLeadAutoConvert,
  updateAttendanceSettings,
  validateReferralCode,
  trackReferralClick,
} from '../controllers/auth';
import { getProfile, updateProfile } from '../controllers/profile';
import { rateLimit, emailKey } from '../middleware/rateLimit';

// ── Brute-force protection ───────────────────────────────────────────────────
// Two layers per sensitive endpoint: per IP (one machine hammering anything) and
// per ACCOUNT (a botnet hammering one email from many IPs). Login counts only
// failures, so signing in normally never uses the budget. In-memory per process —
// move to Redis if you run several instances (see middleware/rateLimit.ts).


const FIFTEEN_MIN = 15 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
const loginIpLimiter = rateLimit({ name: 'auth-login-ip', code: 'RATE_LIMITED', windowMs: FIFTEEN_MIN, max: 30, skipSuccessful: true, message: 'Too many login attempts. Try again in a few minutes.' });
const loginAccountLimiter = rateLimit({ name: 'auth-login-acct', code: 'RATE_LIMITED', windowMs: FIFTEEN_MIN, max: 8, skipSuccessful: true, key: emailKey('login'), message: 'Too many failed logins for this account. Try again in a few minutes, or reset your password.' });
// Sign-up creates an account AND sends an OTP email every time, so it is limited too: per IP (successful
// sign-ups count — creating accounts in bulk is the abuse) and per email address (stops hammering one
// address with sign-ups / probing which emails are registered).
const registerIpLimiter = rateLimit({ name: 'auth-register-ip', code: 'RATE_LIMITED', windowMs: ONE_HOUR, max: 10, message: 'Too many sign-up attempts from this network. Try again later.' });
const registerAccountLimiter = rateLimit({ name: 'auth-register-acct', code: 'RATE_LIMITED', windowMs: ONE_HOUR, max: 5, key: emailKey('register'), message: 'Too many sign-up attempts for this email. Try again later.' });
const codeCheckIpLimiter = rateLimit({ name: 'auth-code-check-ip', code: 'RATE_LIMITED', windowMs: FIFTEEN_MIN, max: 30, message: 'Too many attempts. Try again in a few minutes.' });
const codeCheckAccountLimiter = rateLimit({ name: 'auth-code-check-acct', code: 'RATE_LIMITED', windowMs: FIFTEEN_MIN, max: 10, key: emailKey('code-check'), message: 'Too many attempts. Request a new code and try again in a few minutes.' });
const codeSendIpLimiter = rateLimit({ name: 'auth-code-send-ip', code: 'RATE_LIMITED', windowMs: ONE_HOUR, max: 15, message: 'Too many code requests. Try again later.' });
const codeSendAccountLimiter = rateLimit({ name: 'auth-code-send-acct', code: 'RATE_LIMITED', windowMs: ONE_HOUR, max: 5, key: emailKey('code-send'), message: 'Too many code requests for this account. Try again later.' });

// Public and unauthenticated, so limit it: stops anyone from scanning the
// endpoint to discover which referral codes exist.
const referralCodeLimiter = rateLimit({ name: 'auth-referral-code', windowMs: 10 * 60 * 1000, max: 30 });
// Referral link visits: one call per landing, so a generous per-IP cap only
// stops scripted click inflation.
const referralClickLimiter = rateLimit({ name: 'auth-referral-click', windowMs: 10 * 60 * 1000, max: 60 });

const router = Router();
// Credential fields must be plain strings. Blocks NoSQL operator injection
// like {"email": {"$ne": null}} on login / verify / reset.
router.use((req, res, next) => {
  // A request with no body leaves req.body undefined in Express 5 — give every handler below an object (D-17).
  if (req.body === undefined || req.body === null) req.body = {};
  for (const k of ['email', 'otp', 'password', 'newPassword', 'currentPassword', 'purpose', 'referralCode']) {
    const v = req.body?.[k];
    if (v !== undefined && v !== null && typeof v !== 'string') {
      res.status(400).json({ message: `${k} must be a string` });
      return;
    }
  }
  next();
});

router.post('/employee-setup', rateLimit({name:'auth-employee-setup',code:'RATE_LIMITED',windowMs:15*60*1000,max:20}), async(req,res)=>{
 try{await consumeEmployeeSetup(req.body?.memberId,req.body?.token,req.body?.password);res.json({message:'Password set. You can now log in using your email and password.'});}
 catch(error:any){res.status(error.status||500).json({message:error.status?error.message:'Unable to set password. Please try again.'});}
});

/**
 * @swagger
 * tags:
 *   name: Auth
 *   description: Client registration and onboarding
 */

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     summary: Step 1 — Create a new account
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, jobTitle, email, password, phone, countryIso, acceptedTerms]
 *             properties:
 *               name:
 *                 type: string
 *                 example: Jordan Blake
 *               jobTitle:
 *                 type: string
 *                 example: VP of Sales
 *               email:
 *                 type: string
 *                 format: email
 *                 example: jordan@acme.com
 *               password:
 *                 type: string
 *                 minLength: 8
 *                 maxLength: 72
 *                 description: 8–72 characters with at least one letter and one number
 *                 example: supersecret123
 *               phone:
 *                 type: string
 *                 description: National number, digits only (no dial code); length is checked per country
 *                 example: "4155550142"
 *               countryIso:
 *                 type: string
 *                 example: US
 *               acceptedTerms:
 *                 type: boolean
 *                 description: Must be true — the Terms of Service and Privacy Policy box (the time is stored as termsAcceptedAt)
 *               pricingConfigurationId:
 *                 type: string
 *                 description: Optional — a configuration saved in the public pricing calculator; bound to the new workspace when pricingSessionToken matches
 *               pricingSessionToken:
 *                 type: string
 *     responses:
 *       201:
 *         description: Account created — a 6-digit verification code is emailed to the address given (valid 10 minutes)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 userId:  { type: string }
 *                 pricingConfigurationId: { type: string, description: present when the calculator configuration was bound }
 *       400:
 *         description: A field is missing or invalid — { message, field } names the input to fix (name 2–80 letters, valid email, strong password, phone length for the country, terms accepted)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       409:
 *         description: Email already in use (as a workspace owner or an invited team member)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/register', registerIpLimiter, registerAccountLimiter, register);

/**
 * @swagger
 * /api/auth/verify-otp:
 *   post:
 *     summary: Step 2 — Verify email OTP and receive JWT
 *     tags: [Auth]
 *     description: >
 *       A 6-digit code is emailed to the user on register; it's valid for 10 minutes and single-use.
 *       On success, returns a JWT to use as `Bearer <token>` for protected routes.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, otp]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: jordan@acme.com
 *               otp:
 *                 type: string
 *                 example: "123456"
 *     responses:
 *       200:
 *         description: Email verified — JWT returned
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 token:   { type: string, description: JWT to use in Authorization header }
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:                 { type: string }
 *                     name:               { type: string }
 *                     email:              { type: string }
 *                     isVerified:         { type: boolean }
 *                     onboardingComplete: { type: boolean }
 *       400:
 *         description: Invalid OTP
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: User not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/verify-otp', codeCheckIpLimiter, codeCheckAccountLimiter, verifyOtp);

/**
 * @swagger
 * /api/auth/resend-otp:
 *   post:
 *     summary: Resend a verification or password-reset OTP
 *     tags: [Auth]
 *     description: >
 *       Issues a fresh 6-digit code (valid 10 minutes, replacing any earlier one) and emails it again.
 *       `purpose: "verify-email"` is for the register → verify-otp flow (404s on an unknown email, since
 *       the caller already knows the account exists); `purpose: "reset-password"` is for the
 *       forgot-password → reset-password flow and always returns 200 to avoid leaking whether the
 *       account exists, matching /api/auth/forgot-password.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, purpose]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: jordan@acme.com
 *               purpose:
 *                 type: string
 *                 enum: [verify-email, reset-password]
 *                 example: verify-email
 *     responses:
 *       200:
 *         description: Code resent (or silently skipped for an unknown email, when purpose is reset-password)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *       400:
 *         description: Missing/invalid fields, or email is already verified (purpose = verify-email)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: User not found (purpose = verify-email only)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/resend-otp', codeSendIpLimiter, codeSendAccountLimiter, resendOtp);

/**
 * @swagger
 * /api/auth/profile/company:
 *   post:
 *     summary: Step 3 — Save company details
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [companyName, industry, size]
 *             properties:
 *               companyName:
 *                 type: string
 *               website:
 *                 type: string
 *               industry:
 *                 type: string
 *                 enum: [saas, finance, retail, health, agency, other]
 *                 description: "Possible values: saas | finance | retail | health | agency | other"
 *               size:
 *                 type: string
 *                 enum: ["1-10", "11-50", "51-200", "201+"]
 *                 description: "Possible values: 1-10 | 11-50 | 51-200 | 201+"
 *           examples:
 *             saas_startup:
 *               summary: SaaS startup (1–10 people)
 *               value:
 *                 companyName: Acme Corp
 *                 website: https://acme.com
 *                 industry: saas
 *                 size: "1-10"
 *             finance_mid:
 *               summary: Finance company (51–200 people)
 *               value:
 *                 companyName: Capital Partners
 *                 website: https://capitalpartners.com
 *                 industry: finance
 *                 size: "51-200"
 *             health_large:
 *               summary: Health organization (201+ people)
 *               value:
 *                 companyName: MediGroup
 *                 industry: health
 *                 size: "201+"
 *     responses:
 *       200:
 *         description: Company details saved
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 company:
 *                   type: object
 *                   properties:
 *                     name:     { type: string }
 *                     website:  { type: string }
 *                     industry: { type: string }
 *                     size:     { type: string }
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       400:
 *         description: Missing required fields
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/profile/company', requireOwnerOrAdminAccess, saveCompany);

/**
 * @swagger
 * /api/auth/profile/modules:
 *   post:
 *     summary: Step 4 — Choose which module categories interest the workspace
 *     tags: [Auth]
 *     description: >
 *       Shown between Company (Step 3) and Business/Legal (Step 5, the final step that
 *       completes onboarding). Records which of the 5 registration-time module
 *       categories (CRM & Sales, Finance, Lead Capture & Integrations, Projects &
 *       Tasks, HR & Operations — see `src/config/registrationModules.ts`) the workspace
 *       is interested in. This catalog is separate from the `Module` collection that
 *       backs Team permissions (GET /api/modules) — it is purely a signup-time record
 *       of intent and does not gate access to anything. Every key is re-validated
 *       server-side against the fixed category list — an unknown key is rejected
 *       rather than silently stored. Write-only: never echoed back here, and never
 *       appears in the response of GET /api/auth/me or POST /api/auth/login on any
 *       later session — it's stored for the backend/business side only.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [selectedModules]
 *             properties:
 *               selectedModules:
 *                 type: array
 *                 items:
 *                   type: string
 *                   enum: [crm_sales, finance, lead_capture, projects_tasks, hr_operations]
 *                 minItems: 1
 *                 example: ["crm_sales", "finance", "projects_tasks"]
 *     responses:
 *       200:
 *         description: Module selection saved
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *       400:
 *         description: Empty selection, or one or more unknown category keys
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/profile/modules', requireOwnerOrAdminAccess, saveModules);

/**
 * @swagger
 * /api/auth/settings/currency:
 *   put:
 *     summary: Update workspace currency (owner only)
 *     description: Sets the currency the workspace deals in. Defaults to INR for every new workspace.
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currency]
 *             properties:
 *               currency:
 *                 type: string
 *                 enum: [INR, USD, EUR, GBP, AUD, CAD, SGD, AED, JPY, CNY]
 *                 description: "Possible values: INR | USD | EUR | GBP | AUD | CAD | SGD | AED | JPY | CNY"
 *           examples:
 *             switch_to_usd:
 *               summary: Switch workspace to USD
 *               value:
 *                 currency: USD
 *     responses:
 *       200:
 *         description: Currency updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:  { type: string }
 *                 currency: { type: string }
 *       400:
 *         description: Missing or invalid currency
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Owner access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.put('/settings/currency', requireOwnerOrAdminAccess, updateCurrency);

/**
 * @swagger
 * /api/auth/settings/attendance:
 *   put:
 *     summary: Update workspace attendance policy (owner only)
 *     description: >
 *       Sets the workspace's daily/half-day/present hour thresholds and, optionally,
 *       its weekly off days. All fields are optional — only the ones sent are changed.
 *       `weeklyOffDays` is written through to the workspace's default Shift.workDays
 *       (auto-created if none exists yet) rather than stored separately, so there's
 *       one source of truth. The response also includes derived fields that are never
 *       stored directly: `weeklyRequiredHours` (dailyRequiredHours x working days) and
 *       `workingDays` (the inverse of weeklyOffDays).
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               dailyRequiredHours:
 *                 type: number
 *                 minimum: 1
 *                 maximum: 24
 *                 description: Hours that make up a full required day.
 *               minimumPresentHours:
 *                 type: number
 *                 minimum: 1
 *                 maximum: 24
 *                 description: Hours worked needed to count as a full 'present' day. Must be <= dailyRequiredHours.
 *               minimumHalfDayHours:
 *                 type: number
 *                 minimum: 1
 *                 maximum: 24
 *                 description: Hours worked needed to avoid being marked 'absent'. Must be < minimumPresentHours.
 *               weeklyOffDays:
 *                 type: array
 *                 items: { type: integer, minimum: 0, maximum: 6 }
 *                 description: "0=Sunday … 6=Saturday. Written onto the default shift's workDays. At least one working day must remain."
 *           examples:
 *             default_policy:
 *               summary: Standard 8h day, Sun+Sat off
 *               value:
 *                 dailyRequiredHours: 8
 *                 minimumPresentHours: 8
 *                 minimumHalfDayHours: 4
 *                 weeklyOffDays: [0, 6]
 *     responses:
 *       200:
 *         description: Attendance settings updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 attendanceSettings:
 *                   type: object
 *                   properties:
 *                     dailyRequiredHours:  { type: number }
 *                     minimumPresentHours: { type: number }
 *                     minimumHalfDayHours: { type: number }
 *                     weeklyRequiredHours: { type: number, description: Derived, not stored }
 *                     workingDays:         { type: array, items: { type: integer }, description: Derived from the default shift }
 *                     weeklyOffDays:       { type: array, items: { type: integer }, description: Derived from the default shift }
 *       400:
 *         description: Invalid thresholds or weeklyOffDays
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Owner access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.put('/settings/attendance', requireOwner, updateAttendanceSettings);

/**
 * @swagger
 * /api/auth/settings/lead-auto-assign:
 *   put:
 *     summary: Toggle lead auto-assignment (owner only)
 *     description: >
 *       When enabled, a new lead created without an explicit owner or assignee is
 *       round-robin'd to a Manager-access team member (with leads:write permission,
 *       and not on approved leave that day). The Manager then manually hands it off
 *       to a specific teammate via PATCH /api/leads/{id}/assign. Off by default.
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [enabled]
 *             properties:
 *               enabled:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Lead auto-assign setting updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 leadAutoAssign:
 *                   type: object
 *                   properties:
 *                     enabled: { type: boolean }
 *                     lastAssignedMemberId: { type: string, nullable: true }
 *       400:
 *         description: Missing or invalid enabled flag
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Owner access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.put('/settings/lead-auto-assign', requireOwnerOrAdminAccess, updateLeadAutoAssign);
router.get('/settings/lead-automation', requireOwnerOrAdminAccess, getLeadAutomation);
router.put('/settings/lead-auto-convert', requireOwnerOrAdminAccess, updateLeadAutoConvert);

/**
 * @swagger
 * /api/auth/profile/business:
 *   post:
 *     summary: Step 5 — Save business & legal details (completes onboarding)
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [legalEntity, country]
 *             properties:
 *               legalEntity:
 *                 type: string
 *                 enum: [LLC, C-Corp, S-Corp, "Sole Proprietor", Partnership, Non-profit]
 *                 description: "Possible values: LLC | C-Corp | S-Corp | Sole Proprietor | Partnership | Non-profit"
 *               taxId:
 *                 type: string
 *               country:
 *                 type: string
 *               zip:
 *                 type: string
 *               address:
 *                 type: string
 *               city:
 *                 type: string
 *               state:
 *                 type: string
 *           examples:
 *             llc_us:
 *               summary: LLC in the United States
 *               value:
 *                 legalEntity: LLC
 *                 taxId: 12-3456789
 *                 country: United States
 *                 zip: "94107"
 *                 address: 500 Market Street, Suite 400
 *                 city: San Francisco
 *                 state: California
 *             ccorp_us:
 *               summary: C-Corp in the United States
 *               value:
 *                 legalEntity: C-Corp
 *                 taxId: 98-7654321
 *                 country: United States
 *                 zip: "10001"
 *                 address: 350 Fifth Avenue
 *                 city: New York
 *                 state: New York
 *             sole_uk:
 *               summary: Sole Proprietor in the UK
 *               value:
 *                 legalEntity: Sole Proprietor
 *                 country: United Kingdom
 *                 zip: EC1A 1BB
 *                 city: London
 *     responses:
 *       200:
 *         description: Onboarding complete
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:                 { type: string }
 *                     name:               { type: string }
 *                     email:              { type: string }
 *                     onboardingComplete: { type: boolean }
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       400:
 *         description: Missing required fields
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/profile/business', requireOwnerOrAdminAccess, saveBusiness);

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Log in with email and password
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: jordan@acme.com
 *               password:
 *                 type: string
 *                 example: supersecret123
 *     description: >
 *       Works for both owner accounts and invited team members (credentialType: password).
 *       Response includes `accountType` ("owner" | "member") and, for members, `firstLogin` and `permissions`.
 *       If `firstLogin` is true, force the user to change their password before proceeding.
 *     responses:
 *       200:
 *         description: Login successful — JWT returned
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 token:   { type: string }
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:                 { type: string }
 *                     name:               { type: string }
 *                     email:              { type: string }
 *                     accountType:
 *                       type: string
 *                       description: "Possible values: owner | member"
 *                       enum: [owner, member]
 *                     isVerified:         { type: boolean, description: "Present for owner accounts only" }
 *                     onboardingComplete: { type: boolean, description: "Present for owner accounts only" }
 *                     firstLogin:         { type: boolean, description: "Present for member accounts only — true means they must change their temp password" }
 *                     role:
 *                       type: string
 *                       description: "Present for member accounts only. Possible values: admin | manager | rep | marketing | viewer"
 *                     permissions:        { type: array, description: "Present for member accounts only" }
 *       400:
 *         description: Missing fields
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Invalid credentials
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Email not verified
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/login', loginIpLimiter, loginAccountLimiter, login);

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     summary: Get current user profile
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Current user's profile
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:                 { type: string }
 *                     name:               { type: string }
 *                     jobTitle:           { type: string }
 *                     email:              { type: string }
 *                     phone:              { type: string }
 *                     isVerified:         { type: boolean }
 *                     onboardingComplete: { type: boolean }
 *                     company:            { type: object }
 *                     business:           { type: object }
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/me', requireAuth, getMe);

/**
 * @swagger
 * /api/auth/profile:
 *   get:
 *     summary: Everything the signed-in person gave us at registration (for the Profile page)
 *     description: >
 *       Owners get personal, company, business, chosen modules and referral code.
 *       Team members get their name/email, their HR record (read-only) and the workspace's
 *       company name only — never the owner's legal, tax or address details.
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: The profile
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 profile:
 *                   type: object
 *                   properties:
 *                     accountType:      { type: string, enum: [owner, member] }
 *                     canEditWorkspace: { type: boolean }
 *                     personal:         { type: object }
 *                     company:          { type: object }
 *                     business:         { type: object, description: Owner only }
 *                     selectedModules:  { type: array, items: { type: string }, description: Owner only }
 *                     work:             { type: object, description: Member only }
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *   put:
 *     summary: Update your own personal details
 *     description: >
 *       Owners can change name, job title and phone. Team members can change their name only.
 *       Email is the login identifier and cannot be changed here. Company, business and
 *       module changes use POST /api/auth/profile/company | business | modules.
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:       { type: string, maxLength: 100 }
 *               jobTitle:   { type: string, maxLength: 100 }
 *               phone:      { type: string, description: Digits only, no dial code }
 *               countryIso: { type: string, description: Required with phone, e.g. IN }
 *     responses:
 *       200:
 *         description: Updated
 *       400:
 *         description: Validation error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/profile', requireWorkspaceUser, getProfile);
router.put('/profile', requireWorkspaceUser, updateProfile);

/**
 * @swagger
 * /api/auth/forgot-password:
 *   post:
 *     summary: Request a password reset OTP
 *     tags: [Auth]
 *     description: >
 *       Emails a 6-digit password reset code to the provided address, valid for 10 minutes and single-use.
 *       Always returns 200 (even for unknown emails) to prevent email enumeration.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: jordan@acme.com
 *     responses:
 *       200:
 *         description: OTP sent (or silently skipped for unknown email)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 */
router.post('/forgot-password', codeSendIpLimiter, codeSendAccountLimiter, forgotPassword);

/**
 * @swagger
 * /api/auth/reset-password:
 *   post:
 *     summary: Reset password using OTP
 *     tags: [Auth]
 *     description: >
 *       Verifies the OTP from the forgot-password flow and sets a new password.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, otp, newPassword]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: jordan@acme.com
 *               otp:
 *                 type: string
 *                 example: "123456"
 *               newPassword:
 *                 type: string
 *                 minLength: 8
 *                 example: newsecret456
 *     responses:
 *       200:
 *         description: Password reset successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *       400:
 *         description: Invalid OTP or missing fields
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         description: User not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/reset-password', codeCheckIpLimiter, codeCheckAccountLimiter, resetPassword);

/**
 * @swagger
 * /api/auth/change-password:
 *   post:
 *     summary: Change password (authenticated)
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Works for both owner accounts and team members.
 *       For team members on their first login (`firstLogin: true`), `currentPassword` is their temporary password.
 *       On success, `firstLogin` is set to false for team members.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currentPassword, newPassword]
 *             properties:
 *               currentPassword:
 *                 type: string
 *                 example: supersecret123
 *               newPassword:
 *                 type: string
 *                 minLength: 8
 *                 example: newsecret456
 *     responses:
 *       200:
 *         description: Password changed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *       400:
 *         description: Missing fields or same password
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Current password is incorrect
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
// Per-account limit on wrong current-password guesses (an attacker holding a stolen token could otherwise brute-force it).
const changePasswordLimiter = rateLimit({ name: 'auth-change-password', code: 'RATE_LIMITED', windowMs: FIFTEEN_MIN, max: 8, skipSuccessful: true, key: (req) => `change-password:${(req as any).userId}`, message: 'Too many failed attempts. Try again in a few minutes.' });
router.post('/change-password', requireAuth, changePasswordLimiter, changePassword);
// Sign out of this device: the token used for this request stops working everywhere (D-07).
router.post('/logout', requireAuth, logout);
// Sign out of every device: tokens issued before now stop working.
router.post('/logout-all', requireAuth, logoutAll);

/**
 * @swagger
 * /api/auth/referral-code/validate:
 *   post:
 *     summary: Check an affiliate referral code on the registration form
 *     description: >
 *       Proxies to the Cubigent Partner service. Always 200. `valid` is true,
 *       false, or null when the partner service is unreachable (the person can
 *       still continue; the code is re-checked at signup). Rate limited per IP.
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code]
 *             properties:
 *               code:  { type: string, example: RAHUL-7K4P }
 *               email: { type: string, description: Used to reject self-referral }
 *     responses:
 *       200:
 *         description: Result of the check
 *       429:
 *         description: Too many checks from this IP
 */
router.post('/referral-code/validate', referralCodeLimiter, validateReferralCode);

// Visit to the affiliate referral link https://<crm>/register/CODE — counted
// on the partner service like a /r/CODE click. Always 200.
router.post('/referral-click', referralClickLimiter, trackReferralClick);

export default router;