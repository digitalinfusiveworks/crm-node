// Email address verification with Amazon SES Email Validation (GetEmailAddressInsights).
//
//   const result = await verifyEmail(workspaceId, address);
//   if (result.warning) …   // warn only: never block a save or a one-to-one send on this
//
// verifyEmail() never throws. When it cannot tell (switched off, no credits, AWS down) the status is 'unknown'.
// AWS charges per call, so: broken syntax, known hard bounces and cached answers cost nothing; only a real call
// takes workspace email credits, and a failed call gives them back.
import mongoose from 'mongoose';
import { GetEmailAddressInsightsCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import EmailSuppression from '../models/EmailSuppression';
import EmailVerification from '../models/EmailVerification';
import { consumeVerificationCredits, releaseCredits, reserveCredits } from './emailCreditService';
import { EMAIL_RE } from './automation/rules';

type Id = string | mongoose.Types.ObjectId;

export type VerificationStatus = 'deliverable' | 'risky' | 'undeliverable' | 'unknown';
export type UnknownReason = 'disabled' | 'insufficient_credits' | 'unavailable';

export interface VerificationResult {
  email: string;
  status: VerificationStatus;
  /** Set only when status is 'unknown'. */
  reason: UnknownReason | null;
  disposable: boolean;
  roleAddress: boolean;
  randomInput: boolean;
  /** Text to show next to the address, or null when there is nothing to warn about. */
  warning: string | null;
  /** Email credits this call took. */
  creditsUsed: number;
}

export const verificationEnabled = (): boolean => process.env.EMAIL_VERIFICATION_ENABLED === 'true';

export function creditsPerVerification(): number {
  const n = Number(process.env.EMAIL_VERIFICATION_CREDITS);
  return Number.isInteger(n) && n >= 0 ? n : 1;
}

let client: SESv2Client | null = null;
const ses = (): SESv2Client => (client ??= new SESv2Client({
  region: process.env.SES_REGION || process.env.AWS_REGION || 'ap-south-1',
  maxAttempts: 1, // every attempt is billed
  requestHandler: { connectionTimeout: 3_000, requestTimeout: 8_000, throwOnRequestTimeout: true },
}));

type Verdict = Pick<VerificationResult, 'status' | 'disposable' | 'roleAddress' | 'randomInput'>;
const NO_FLAGS = { disposable: false, roleAddress: false, randomInput: false };

/** Pure: AWS's MailboxValidation block → our verdict. null = AWS gave no overall verdict. */
export function toVerdict(validation: any): Verdict | null {
  const overall = validation?.IsValid?.ConfidenceVerdict;
  const status = ({ HIGH: 'deliverable', MEDIUM: 'risky', LOW: 'undeliverable' } as const)[overall as 'HIGH' | 'MEDIUM' | 'LOW'];
  if (!status) return null;
  const high = (key: string) => validation?.Evaluations?.[key]?.ConfidenceVerdict === 'HIGH';
  return { status, disposable: high('IsDisposable'), roleAddress: high('IsRoleAddress'), randomInput: high('IsRandomInput') };
}

export function warningFor(v: Verdict): string | null {
  if (v.status === 'undeliverable') return 'This email address is likely undeliverable.';
  if (v.disposable) return 'This looks like a temporary (disposable) email address.';
  if (v.status === 'risky') return 'This email address may not be deliverable.';
  return null;
}

const result = (email: string, v: Verdict, creditsUsed = 0): VerificationResult =>
  ({ email, ...v, reason: null, warning: warningFor(v), creditsUsed });
const unknown = (email: string, reason: UnknownReason): VerificationResult =>
  ({ email, status: 'unknown', reason, ...NO_FLAGS, warning: null, creditsUsed: 0 });

async function askAws(workspaceId: Id, email: string): Promise<VerificationResult> {
  const cost = creditsPerVerification();
  if (cost > 0 && !(await reserveCredits(workspaceId, cost))) return unknown(email, 'insufficient_credits');

  let verdict: Verdict | null = null;
  try {
    const out = await ses().send(new GetEmailAddressInsightsCommand({ EmailAddress: email }));
    verdict = toVerdict(out.MailboxValidation);
  } catch (err: any) {
    console.error(`[emailVerification] SES call failed: ${err?.name}: ${err?.message}`);
  }
  if (!verdict) {
    if (cost > 0) await releaseCredits(workspaceId, cost);
    return unknown(email, 'unavailable');
  }

  if (cost > 0) await consumeVerificationCredits(workspaceId, cost);
  await EmailVerification.updateOne({ address: email }, { $set: { ...verdict, checkedAt: new Date() } }, { upsert: true })
    .catch((e) => console.error('[emailVerification] could not cache the result', e));
  return result(email, verdict, cost);
}

// Two requests for the same address at the same moment share one paid call.
const inFlight = new Map<string, Promise<VerificationResult>>();

export async function verifyEmail(workspaceId: Id, address: string): Promise<VerificationResult> {
  const email = String(address ?? '').trim().toLowerCase();
  try {
    if (email.length > 254 || !EMAIL_RE.test(email)) return result(email, { status: 'undeliverable', ...NO_FLAGS });
    if (await EmailSuppression.exists({ address: email })) return result(email, { status: 'undeliverable', ...NO_FLAGS });

    const hit = await EmailVerification.findOne({ address: email }).lean();
    if (hit) return result(email, { status: hit.status, disposable: hit.disposable, roleAddress: hit.roleAddress, randomInput: hit.randomInput });

    if (!verificationEnabled()) return unknown(email, 'disabled');

    const key = `${workspaceId}:${email}`;
    let pending = inFlight.get(key);
    if (!pending) {
      pending = askAws(workspaceId, email).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return await pending;
  } catch (err) {
    console.error('[emailVerification] failed', err);
    return unknown(email, 'unavailable');
  }
}
