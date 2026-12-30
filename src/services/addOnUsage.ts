/**
 * Usage add-ons folded into what a workspace may use (see entitlementService).
 * Kept free of billing-service imports so entitlementService can use it without a cycle.
 *
 *  - storage, AI credits and WhatsApp credits are ALLOWANCES: they add to the plan's
 *    limits while the pack is active (1 month from payment) and fall away afterwards.
 *  - emails are a BALANCE: the credits are added to the workspace's email credit account
 *    once, when the payment lands (emailCreditService.grantPurchasedCredits), and carry over
 *    until used, exactly like every other purchased email credit. So emails are deliberately
 *    NOT added to `limits.emailCredits` here; that limit sizes the monthly plan allocation,
 *    and counting them there too would grant them twice.
 */
import mongoose from 'mongoose';
import UsageAddOn, { IUsageAddOn } from '../models/UsageAddOn';

export type AddOnUsage = IUsageAddOn['usage'];
type Id = string | mongoose.Types.ObjectId;

/** How long a pack stays active after payment. */
export const ADDON_VALID_MONTHS = 1;

export const NO_ADDON_USAGE: AddOnUsage = { aiCredits: 0, emailCredits: 0, storageBytes: 0, whatsappCredits: 0 };

export interface ActiveAddOn {
  id: string;
  packCode: string;
  packName: string;
  usage: AddOnUsage;
  startsAt: Date;
  expiresAt: Date;
}

/** Packs paid for and running at `now`. */
export async function activeAddOns(workspaceId: Id, now = new Date()): Promise<ActiveAddOn[]> {
  const rows = await UsageAddOn.find({
    workspaceId, status: 'active', startsAt: { $lte: now }, expiresAt: { $gt: now },
  }).sort({ expiresAt: 1 }).lean();
  return rows.map((r: any) => ({
    id: String(r._id), packCode: r.packCode, packName: r.packName,
    usage: { ...NO_ADDON_USAGE, ...(r.usage || {}) }, startsAt: r.startsAt, expiresAt: r.expiresAt,
  }));
}

/** Total of several packs (pure). */
export function sumAddOnUsage(addOns: Array<{ usage: Partial<AddOnUsage> }>): AddOnUsage {
  const out: AddOnUsage = { ...NO_ADDON_USAGE };
  for (const a of addOns) {
    for (const k of Object.keys(out) as Array<keyof AddOnUsage>) out[k] += Math.max(0, Number(a.usage?.[k]) || 0);
  }
  return out;
}

/**
 * Plan limits plus the pack allowances (pure). A limit of null means unlimited and stays
 * unlimited. Emails are intentionally left alone (see the file header).
 */
export function applyAddOnLimits<T extends Record<string, any>>(limits: T, extra: AddOnUsage): T {
  const out: Record<string, any> = { ...limits };
  for (const k of ['aiCredits', 'storageBytes', 'whatsappCredits'] as const) {
    if (extra[k] > 0 && typeof out[k] === 'number') out[k] += extra[k];
  }
  return out as T;
}
