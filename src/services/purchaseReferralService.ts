/**
 * Referral code entered when BUYING (pricing / checkout page), for people who signed up on their
 * own and so have no Partner of Record. It runs through exactly the same machinery as a code typed at
 * registration: the partner service locks the workspace to that affiliate (source "code"), and from then
 * on every payment reaches the affiliate through the normal `invoice.paid` commission flow.
 *
 * Why this must finish BEFORE payment starts: the partner service ignores a payment for a workspace
 * it does not know as referred ("organization is not referred") and never goes back for it. So:
 *   - the call is synchronous and its answer is final for this purchase;
 *   - nothing is saved on the workspace unless the partner service confirmed the attribution
 *     (a failed or rejected attempt leaves no trace for the retry job to attribute later, after the
 *     customer chose to carry on without the code);
 *   - an unreachable partner service or a bad code STOPS the purchase with a clear message. The
 *     customer decides: try again, or remove the code and pay. We never silently lose a commission.
 *   - a LEFTOVER code on a workspace that can't use one (already referred, already paid) is ignored.
 *     It must never block a legitimate payment.
 *
 * Eligibility mirrors the partner service's own rules (existing customer, locked Partner of Record,
 * self-referral). The partner service stays the authority; these checks only give earlier, clearer answers.
 */
import mongoose from 'mongoose';
import User from '../models/User';
import Subscription from '../models/Subscription';
import BillingPayment from '../models/BillingPayment';
import {
  buildSignupPayload, requestSignupAttribution, normalizeReferralCode, isWellFormedReferralCode,
  invalidCodeMessage, isAffiliateConfigured,
} from './affiliateService';
import { BillingError, audit } from './payments/billingSupport';

type Id = string | mongoose.Types.ObjectId;

export type ReferralState =
  | { canEnterCode: true }
  | { canEnterCode: false; reason: 'ALREADY_REFERRED'; code?: string; pending: boolean }
  | { canEnterCode: false; reason: 'ALREADY_CUSTOMER' }
  | { canEnterCode: false; reason: 'NOT_AVAILABLE' };

/** Has this workspace ever paid? (Then it is an existing customer: no new referral.) */
async function hasPaidBefore(workspaceId: Id): Promise<boolean> {
  const [payment, sub] = await Promise.all([
    BillingPayment.exists({ workspaceId, paymentIndex: { $gt: 0 } }),
    Subscription.exists({ workspaceId, paidCount: { $gt: 0 } }),
  ]);
  return !!(payment || sub);
}

/** What the pricing / checkout page may show: a code box, or why there isn't one. */
export async function getReferralState(workspaceId: Id): Promise<ReferralState> {
  if (!isAffiliateConfigured()) return { canEnterCode: false, reason: 'NOT_AVAILABLE' };
  const owner: any = await User.findById(workspaceId).select('referral');
  const ref = owner?.referral;
  // A code typed at signup that is attributed, or still being applied, is already the answer.
  // Only a final "not attributed" (e.g. a rejected code) leaves room for another try.
  if (ref?.code && ref.status !== 'not_attributed') {
    return { canEnterCode: false, reason: 'ALREADY_REFERRED', code: ref.code, pending: ref.status !== 'attributed' };
  }
  if (await hasPaidBefore(workspaceId)) return { canEnterCode: false, reason: 'ALREADY_CUSTOMER' };
  return { canEnterCode: true };
}

/** Turns the partner service's "not attributed" reason into a status and a message for the customer. */
export function interpretRejection(reason: string): { kind: 'invalid' | 'ignore'; message: string } {
  const r = String(reason || '').toLowerCase();
  if (r.includes('self')) return { kind: 'invalid', message: invalidCodeMessage('self_referral') };
  if (r.includes('existing customer')) return { kind: 'ignore', message: 'A referral code can only be added before your first payment.' };
  if (r.includes('already locked') || r.includes('already')) return { kind: 'ignore', message: 'This workspace is already linked to a referral.' };
  if (r.includes('rejected') || r.includes('no active eligible')) return { kind: 'invalid', message: invalidCodeMessage('not_found') };
  return { kind: 'invalid', message: "This referral code can't be applied." };
}

export type AttachResult =
  | { status: 'none' }
  | { status: 'attributed'; code: string; partnerCode?: string; alreadyApplied?: boolean }
  | { status: 'ignored'; reason: string };

/**
 * Attach a referral code to this workspace as part of starting a purchase.
 * Resolves for: nothing typed, attributed, or ignored (can't be used here, purchase goes on).
 * Throws BillingError for: invalid code (422 REFERRAL_CODE_INVALID), partner service unreachable (503 REFERRAL_UNAVAILABLE).
 */
export async function attachReferralAtPurchase(workspaceId: Id, rawCode: unknown, actor: string): Promise<AttachResult> {
  const code = normalizeReferralCode(rawCode);
  if (!code) return { status: 'none' };
  if (!isWellFormedReferralCode(code)) throw new BillingError(422, 'REFERRAL_CODE_INVALID', invalidCodeMessage('invalid_format'));

  const owner: any = await User.findById(workspaceId);
  if (!owner) return { status: 'ignored', reason: 'workspace not found' };

  // Retry of a purchase that already attached this very code (payment window closed, tried again).
  if (owner.referral?.code === code && owner.referral.status === 'attributed') {
    return { status: 'attributed', code, partnerCode: owner.referral.partnerCode, alreadyApplied: true };
  }

  const state = await getReferralState(workspaceId);
  if (!state.canEnterCode) return { status: 'ignored', reason: state.reason };
  if (!owner.isVerified) return { status: 'ignored', reason: 'email not verified' };

  const payload = {
    ...buildSignupPayload({ _id: owner._id, name: owner.name, email: owner.email, company: owner.company, referral: { code } as any }),
    // Lets the partner service word its history and notification correctly ("entered when buying a plan").
    entryPoint: 'checkout',
  };
  const outcome = await requestSignupAttribution(payload);

  if (outcome.status === 'failed') {
    throw new BillingError(503, 'REFERRAL_UNAVAILABLE',
      "We couldn't check your referral code right now. Try again in a minute, or remove the code to continue.");
  }
  if (outcome.status === 'not_attributed') {
    const verdict = interpretRejection(outcome.reason);
    if (verdict.kind === 'ignore') return { status: 'ignored', reason: outcome.reason };
    throw new BillingError(422, 'REFERRAL_CODE_INVALID', verdict.message);
  }

  // Confirmed by the partner service: only now is it saved. The guard keeps a concurrent attempt
  // from overwriting a code that was attributed a moment earlier.
  const now = new Date();
  await User.updateOne(
    { _id: owner._id, $or: [{ 'referral.code': { $exists: false } }, { 'referral.status': 'not_attributed' }] },
    { $set: { referral: { code, status: 'attributed', partnerCode: outcome.partnerCode, attributedAt: now, lastAttemptAt: now, attempts: 1, entryPoint: 'checkout' } } },
  );
  await audit({
    workspaceId, actor, action: 'referral.attached_at_checkout', targetType: 'User', targetId: String(owner._id),
    after: { code, partnerCode: outcome.partnerCode },
  });
  return { status: 'attributed', code, partnerCode: outcome.partnerCode };
}
