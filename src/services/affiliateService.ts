import User, { IUser } from '../models/User';

// Client for the Cubigent Partner (affiliate) service's internal API.
// See Cubigent-Partner/backend/README.md, "CRM signup integration" and
// "Referral code on CRM registration".
//
// Env:
//   AFFILIATE_API_URL          e.g. https://partners-api.cubigent.com (no trailing /api)
//   AFFILIATE_INTERNAL_SECRET  must equal CRM_INTERNAL_SECRET on the partner service
//   AFFILIATE_TIMEOUT_MS       optional, default 5000
//
// Rule for everything in this file: the partner service being down, slow or
// misconfigured must NEVER break CRM registration. Functions return a status
// instead of throwing.

export const MAX_REFERRAL_ATTEMPTS = 10;

function config() {
  return {
    baseUrl: (process.env.AFFILIATE_API_URL || '').replace(/\/+$/, ''),
    secret: process.env.AFFILIATE_INTERNAL_SECRET || '',
    timeoutMs: Number(process.env.AFFILIATE_TIMEOUT_MS || 5000),
  };
}

export function isAffiliateConfigured(): boolean {
  const c = config();
  return !!c.baseUrl && !!c.secret;
}

// Same rules as the partner service's utils/referralCode.ts, so obvious junk
// is rejected here without a network call.
export function normalizeReferralCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

export function isWellFormedReferralCode(code: string): boolean {
  return code.length >= 3 && code.length <= 32 && /^[A-Z0-9-]+$/.test(code);
}

type CallResult =
  | { ok: true; status: number; body: any }
  | { ok: false; error: string };

async function callPartnerApi(path: string, body: unknown): Promise<CallResult> {
  const c = config();
  if (!c.baseUrl || !c.secret) return { ok: false, error: 'affiliate integration not configured' };
  try {
    const res = await fetch(`${c.baseUrl}/api/internal/referrals${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cubigent-Internal-Secret': c.secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(c.timeoutMs),
    });
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (res.status === 401 || res.status === 503) {
      // Wrong or missing shared secret on one side — a config problem, not a user problem.
      console.error(`[affiliate] ${path} rejected with ${res.status}; check AFFILIATE_INTERNAL_SECRET / CRM_INTERNAL_SECRET`);
      return { ok: false, error: `partner service returned ${res.status}` };
    }
    if (res.status >= 500 || !parsed) return { ok: false, error: `partner service returned ${res.status}` };
    return { ok: true, status: res.status, body: parsed };
  } catch (err) {
    return { ok: false, error: (err as Error).name === 'TimeoutError' ? 'partner service timed out' : (err as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Code validation (registration form)
// ---------------------------------------------------------------------------

export type CodeCheck =
  | { status: 'valid'; referralCode: string; displayName: string }
  | { status: 'invalid'; referralCode: string; reason: string; message: string }
  | { status: 'unavailable'; referralCode: string };

// Messages shown on the registration page. not_found and inactive share one
// message on purpose, so a suspended partner's code isn't revealed.
export function invalidCodeMessage(reason: string): string {
  if (reason === 'self_referral') return "You can't use your own referral code.";
  return 'This referral code is not valid. Check it or leave the field empty.';
}

// Reason safe to return to the browser: only self_referral is specific,
// everything else collapses to "invalid".
export function publicReason(reason: string): 'self_referral' | 'invalid' {
  return reason === 'self_referral' ? 'self_referral' : 'invalid';
}

export async function checkReferralCode(rawCode: unknown, email?: string): Promise<CodeCheck> {
  const referralCode = normalizeReferralCode(rawCode);
  if (!isWellFormedReferralCode(referralCode)) {
    return { status: 'invalid', referralCode, reason: 'invalid_format', message: invalidCodeMessage('invalid_format') };
  }
  const r = await callPartnerApi('/validate-code', { code: referralCode, email });
  if (!r.ok) return { status: 'unavailable', referralCode };
  if (r.body.valid === true) {
    return { status: 'valid', referralCode: r.body.referralCode || referralCode, displayName: r.body.displayName || 'a Cubigent partner' };
  }
  const reason = String(r.body.reason || 'not_found');
  return { status: 'invalid', referralCode, reason, message: invalidCodeMessage(reason) };
}

// ---------------------------------------------------------------------------
// Referral link visits (/register/:code landing page)
// ---------------------------------------------------------------------------

export interface ReferralClickInput {
  code: string;
  visitorId?: string;
  landingPage?: string;
  referrerUrl?: string;
  userAgent?: string;
  utm?: { source?: string; medium?: string; campaign?: string; term?: string; content?: string };
}

// Tells the partner service that someone opened an affiliate's referral link
// on the CRM (https://<crm>/register/CODE), so the affiliate's Clicks,
// unique visitors and campaign counts stay correct. Best-effort: never
// throws, never blocks the visitor.
export async function trackReferralClick(input: ReferralClickInput): Promise<{ tracked: boolean; visitorId?: string }> {
  const code = normalizeReferralCode(input.code);
  if (!isWellFormedReferralCode(code)) return { tracked: false };
  const r = await callPartnerApi('/click', { ...input, code });
  if (!r.ok || r.body?.tracked !== true) return { tracked: false };
  return { tracked: true, visitorId: typeof r.body.visitorId === 'string' ? r.body.visitorId : undefined };
}

// ---------------------------------------------------------------------------
// Signup attribution (after email verification)
// ---------------------------------------------------------------------------

// The CRM has no separate Organization collection: the owner User *is* the
// workspace, so its _id is used for crmUserId, crmOrganizationId and orgCode.
export function buildSignupPayload(user: Pick<IUser, 'name' | 'email' | 'company' | 'referral'> & { _id: unknown }) {
  const id = String(user._id);
  return {
    referralCode: user.referral?.code,
    crmUserId: id,
    crmOrganizationId: id,
    orgCode: id,
    // Company name is entered after email verification; until then use a
    // placeholder, re-synced by syncReferralOrganizationName().
    organizationName: user.company?.name?.trim() || `${user.name}'s workspace`,
    // Tells the partner service not to overwrite a real company name with the
    // placeholder if the two attribution calls arrive out of order.
    organizationNameIsPlaceholder: !user.company?.name?.trim(),
    existingCustomer: false,
    signupEmail: user.email,
  };
}

export type AttributionOutcome =
  | { status: 'attributed'; partnerCode?: string }
  | { status: 'not_attributed'; reason: string }
  | { status: 'failed'; reason: string };

export function interpretAttributionResponse(r: CallResult): AttributionOutcome {
  if (!r.ok) return { status: 'failed', reason: r.error };
  // 409 = two attribution calls for the same workspace raced on the partner
  // side. The retry will get "duplicate = success", so don't treat it as final.
  if (r.status === 409) return { status: 'failed', reason: 'concurrent attribution, will retry' };
  if (r.body.attributed === true) return { status: 'attributed', partnerCode: r.body.partnerCode };
  return { status: 'not_attributed', reason: String(r.body.reason || 'not attributed') };
}

// One attribution call that does NOT touch the user record. Used when a code is
// added at purchase time (purchaseReferralService), where the caller must know the
// answer before payment starts and only saves it on success.
export async function requestSignupAttribution(payload: Record<string, unknown>): Promise<AttributionOutcome> {
  return interpretAttributionResponse(await callPartnerApi('/signup-attribution', payload));
}

// Sends the signup to the partner service and records the outcome on the
// user. Safe to call repeatedly: the partner service treats a repeat for the
// same workspace as a success. Never throws.
export async function attributeReferralForUser(userId: string): Promise<AttributionOutcome | null> {
  try {
    const user = await User.findById(userId);
    if (!user?.referral?.code || !user.isVerified) return null;
    if (user.referral.status === 'attributed' || user.referral.status === 'not_attributed') return null;

    const outcome = interpretAttributionResponse(await callPartnerApi('/signup-attribution', buildSignupPayload(user)));
    const now = new Date();
    const update: Record<string, unknown> = {
      'referral.status': outcome.status,
      'referral.lastAttemptAt': now,
    };
    const unset: Record<string, 1> = {};
    if (outcome.status === 'attributed') {
      update['referral.partnerCode'] = outcome.partnerCode;
      update['referral.attributedAt'] = now;
      unset['referral.reason'] = 1;
    } else {
      update['referral.reason'] = outcome.reason;
    }
    await User.updateOne(
      { _id: user._id },
      { $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}), $inc: { 'referral.attempts': 1 } },
    );

    if (outcome.status === 'failed') console.warn(`[affiliate] attribution for ${user._id} failed, will retry: ${outcome.reason}`);
    return outcome;
  } catch (err) {
    console.error('[affiliate] attributeReferralForUser crashed', err);
    return null;
  }
}

// Called after the company step so the affiliate sees the real company name
// instead of the placeholder. Best-effort; a failure only affects the name.
export async function syncReferralOrganizationName(userId: string): Promise<void> {
  try {
    const user = await User.findById(userId);
    if (!user?.referral?.code || user.referral.status !== 'attributed' || !user.company?.name) return;
    const r = await callPartnerApi('/signup-attribution', buildSignupPayload(user));
    if (!r.ok) console.warn(`[affiliate] company name sync for ${user._id} failed: ${r.error}`);
  } catch (err) {
    console.error('[affiliate] syncReferralOrganizationName crashed', err);
  }
}

// Called after the company step. If attribution already succeeded, just
// refresh the name; if it is still pending/failed (e.g. the first call is
// slow or the service was down), send it now with the real name. Both calls
// are idempotent on the partner side, so overlapping with an in-flight call
// is harmless.
export async function refreshReferralAfterCompanyStep(userId: string): Promise<void> {
  try {
    const user = await User.findById(userId).select('referral');
    const status = user?.referral?.status;
    if (!user?.referral?.code) return;
    if (status === 'attributed') await syncReferralOrganizationName(userId);
    else if (status === 'pending' || status === 'failed') await attributeReferralForUser(userId);
  } catch (err) {
    console.error('[affiliate] refreshReferralAfterCompanyStep crashed', err);
  }
}