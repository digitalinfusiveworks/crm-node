/**
 * SuperAdmin control over one workspace's purchases — the same rows the customer sees, plus what only an admin may do:
 *
 *   adminWorkspaceDashboard   the customer's dashboard feed + the raw plan facts an admin needs (gateway, reprice, notes)
 *   adminCancelExtra          a monthly extra stops renewing at the end of its paid month (own purchase only)
 *   adminReactivateExtra      undo that
 *   adminEndExtra             end a prepaid extra NOW (no refund is made here — refund the payment separately)
 *   adminGrantExtra           give extra seats / modules free for a term (comp); no payment, no invoice
 *
 * Every write is audit-logged with the admin as actor. None of these touches the main plan.
 */
import mongoose from 'mongoose';
import ExtraPurchase from '../../models/ExtraPurchase';
import Subscription from '../../models/Subscription';
import { isModuleKey } from '../../config/billingModules';
import { invalidateEntitlements } from '../entitlementService';
import { cancelSubscription, reactivateSubscription } from './subscriptionService';
import { liveSubscription } from './subscriptionCommon';
import { dashboard } from './dashboardService';
import { listPurchases } from './extraPurchaseService';
import { BillingError, audit, notifyOwner, day } from './billingSupport';

type Id = string | mongoose.Types.ObjectId;

export async function adminWorkspaceDashboard(workspaceId: Id) {
  const [feed, purchases, main] = await Promise.all([dashboard(workspaceId), listPurchases(workspaceId), liveSubscription(workspaceId, ['trialing', 'active', 'past_due', 'incomplete'])]);
  return {
    ...feed,
    purchases,
    main: main ? {
      id: String(main._id), status: main.status, gateway: main.gateway, engine: main.engine, billingType: main.billingType, planCode: main.planCode,
      seats: main.seats, modules: main.modules, currentPeriodEnd: main.currentPeriodEnd, trialEnd: main.trialEnd, graceEndsAt: main.graceEndsAt,
      nextChargeAt: main.nextChargeAt, cancelAtPeriodEnd: !!main.cancelAtPeriodEnd, renewalMode: main.renewalMode,
      pendingChange: main.pendingChange || null, pendingReprice: main.pendingReprice || null, mandateReauthRequired: !!main.mandateReauthRequired,
    } : null,
  };
}

export const adminCancelExtra = (workspaceId: Id, actorId: string, id: string, reason?: string) =>
  cancelSubscription(workspaceId, actorId, reason || 'Stopped by SuperAdmin', id);

export const adminReactivateExtra = (workspaceId: Id, actorId: string, id: string) => reactivateSubscription(workspaceId, actorId, id);

/** End a prepaid extra purchase right now. Its seats and modules leave the pool at once. */
export async function adminEndExtra(workspaceId: Id, actorId: string, id: string, reason: string) {
  if (!mongoose.isValidObjectId(id)) throw new BillingError(404, 'NO_SUCH_PURCHASE', 'That purchase was not found');
  if (!String(reason || '').trim()) throw new BillingError(422, 'REASON_REQUIRED', 'A reason is required');
  const e = await ExtraPurchase.findOne({ _id: id, workspaceId });
  if (!e) throw new BillingError(404, 'NO_SUCH_PURCHASE', 'That purchase was not found');
  if (e.status !== 'active') throw new BillingError(409, 'ALREADY_ENDED', 'That purchase has already ended');
  const before = { status: e.status, endsAt: e.endsAt };
  e.status = 'expired';
  e.endsAt = new Date();
  await e.save();
  invalidateEntitlements(workspaceId);
  await audit({ workspaceId, actor: actorId, action: 'extra.ended_by_admin', targetType: 'ExtraPurchase', targetId: String(e._id), before, after: { status: 'expired', endsAt: e.endsAt, reason } });
  await notifyOwner(workspaceId, 'plan-expired', 'Your extra seats and modules have ended', `An extra purchase of ${e.seats} seat${e.seats === 1 ? '' : 's'} was ended by our team on ${day(e.endsAt)}. Contact support if this is unexpected.`, '/pricing?mode=add-seats');
  return { ok: true, endedAt: e.endsAt };
}

/** Comp: extra seats / modules for a term, free. Creates no payment or invoice; shows in the pool like any extra. */
export async function adminGrantExtra(workspaceId: Id, actorId: string, body: { seats?: unknown; modules?: unknown; termMonths?: unknown; note?: unknown }) {
  const seats = Math.floor(Number(body.seats) || 0);
  const modules = Array.isArray(body.modules) ? [...new Set((body.modules as unknown[]).map(String))] : [];
  const termMonths = Math.floor(Number(body.termMonths));
  const note = String(body.note || '').trim();
  if (seats < 0 || seats > 5000) throw new BillingError(422, 'INVALID_SEATS', 'seats must be 0–5000');
  const unknown = modules.filter((m) => !isModuleKey(m));
  if (unknown.length) throw new BillingError(422, 'UNKNOWN_MODULE', `Unknown module: ${unknown.join(', ')}`);
  if (seats === 0 && modules.length === 0) throw new BillingError(422, 'NOTHING_TO_GRANT', 'Give at least one seat or one module');
  if (!(termMonths >= 1 && termMonths <= 36)) throw new BillingError(422, 'INVALID_TERM', 'termMonths must be 1–36');
  if (!note) throw new BillingError(422, 'REASON_REQUIRED', 'A note is required for a free grant');
  const main = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due']);
  const startsAt = new Date();
  // Same calendar day `termMonths` later; a 31st clamps to the end of a short month.
  const endsAt = new Date(Date.UTC(startsAt.getUTCFullYear(), startsAt.getUTCMonth() + termMonths, 1, startsAt.getUTCHours(), startsAt.getUTCMinutes()));
  endsAt.setUTCDate(Math.min(startsAt.getUTCDate(), new Date(Date.UTC(endsAt.getUTCFullYear(), endsAt.getUTCMonth() + 1, 0)).getUTCDate()));
  const e = await ExtraPurchase.create({
    workspaceId, paymentIntentId: new mongoose.Types.ObjectId(), // no payment: a fresh id keeps the unique index satisfied
    seats, modules, termMonths, startsAt, endsAt, status: 'active', currency: main?.currency || 'INR', monthlyMinor: 0, amountMinor: 0, taxMinor: 0, totalMinor: 0,
  });
  invalidateEntitlements(workspaceId);
  await audit({ workspaceId, actor: actorId, action: 'extra.granted_by_admin', targetType: 'ExtraPurchase', targetId: String(e._id), after: { seats, modules, termMonths, endsAt, note } });
  await notifyOwner(workspaceId, 'plan-activated', 'Extra seats and modules added to your workspace', `${seats ? `${seats} extra seat${seats === 1 ? '' : 's'}` : ''}${seats && modules.length ? ' and ' : ''}${modules.length ? `${modules.join(', ')}` : ''} added free until ${day(endsAt)}.`, '/dashboard/billing');
  return { id: String(e._id), endsAt };
}
