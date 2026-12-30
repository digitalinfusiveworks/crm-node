/**
 * Small shared helpers for the billing services: owner lookup, buyer details,
 * billing currency, notifications, audit log and the User.billing cache.
 * Kept separate so subscriptionService and paymentService don't import each
 * other at module load.
 */
import mongoose from 'mongoose';
import User, { IUser } from '../../models/User';
import BillingAuditLog from '../../models/BillingAuditLog';
import Subscription, { ISubscription, LIVE_SUBSCRIPTION_STATUSES } from '../../models/Subscription';
import { BillingCurrency, DEFAULT_BILLING_CURRENCY, isBillingCurrency } from '../../config/plans';
import { isIndia } from './tax';
import { normaliseCountry } from '../../utils/countries';
import { codeForName } from '../../utils/gstStates';
import { parseStoredPhone } from '../../utils/phone';
import { CustomerInfo } from './types';
import { getEntitlements, invalidateEntitlements } from '../entitlementService';

type Id = string | mongoose.Types.ObjectId;

export class BillingError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'BillingError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function loadOwner(workspaceId: Id): Promise<IUser> {
  const owner = await User.findById(workspaceId);
  if (!owner) throw new BillingError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  return owner;
}

/** Buyer details: explicit billingDetails win, onboarding `business` / `company` fill gaps. */
export function buyerDetails(owner: IUser) {
  const bd: any = owner.billingDetails || {};
  const b: any = owner.business || {};
  return {
    legalName: bd.legalName || b.legalEntity || owner.company?.name || owner.name,
    gstin: bd.gstin || (b.taxId && /^\d{2}[A-Z0-9]{13}$/i.test(String(b.taxId)) ? String(b.taxId).toUpperCase() : undefined),
    address: bd.address || b.address,
    city: bd.city || b.city,
    state: bd.state || b.state,
    // A stored code wins; older buyers saved a state name but no code, so it is derived from the name (F08).
    stateCode: bd.stateCode || codeForName(bd.state || b.state),
    // An ISO code is shown as the country's name (invoices print it); `countryCode` is the code.
    country: normaliseCountry(bd.country || b.country)?.name || bd.country || b.country,
    countryCode: normaliseCountry(bd.country || b.country)?.code,
    postalCode: bd.postalCode || b.zip,
    email: bd.email || owner.email,
    phone: bd.phone || owner.phone,
  };
}

export function missingBuyerFields(owner: IUser): string[] {
  const d = buyerDetails(owner);
  const missing: string[] = [];
  if (!d.legalName) missing.push('legalName');
  if (!d.country) missing.push('country');
  if (!d.address) missing.push('address');
  if (isIndia(d.country)) {
    if (!d.state && !d.gstin) missing.push('state');
    if (!d.postalCode) missing.push('postalCode');
  }
  return missing;
}

export function customerInfo(owner: IUser): CustomerInfo {
  const d = buyerDetails(owner);
  return { workspaceId: String(owner._id), name: d.legalName || owner.name, email: d.email || owner.email, phone: d.phone };
}

/**
 * The currency we preselect for a workspace that has not chosen one yet: INR for an
 * India-based workspace, USD for every other country. "Where it is based" is the country
 * entered at registration: billing details if the owner set them, else the business
 * country (final signup step), else the country of the phone number given at signup.
 * Only a default: the customer can still switch before their first purchase.
 */
export function suggestedCurrencyFor(owner: IUser): BillingCurrency {
  const country = buyerDetails(owner).country;
  if (country && country.trim()) return isIndia(country) ? 'INR' : 'USD';
  const phoneIso = parseStoredPhone(owner.phone, owner.phoneCountryIso).countryIso;
  if (phoneIso) return phoneIso === 'IN' ? 'INR' : 'USD';
  return DEFAULT_BILLING_CURRENCY;
}

/**
 * The currency a workspace is billed in (pricing v3): the customer CHOOSES it
 * (default: India → INR, anywhere else → USD, see suggestedCurrencyFor) until the first purchase, which locks it on
 * User.billingCurrency (only the SuperAdmin can change it after that).
 * Passing a different currency once it is locked is a 409 CURRENCY_LOCKED.
 */
export function billingCurrencyFor(owner: IUser, requested?: unknown): BillingCurrency {
  const want = requested === undefined || requested === null || requested === '' ? undefined : String(requested).toUpperCase();
  if (want !== undefined && !isBillingCurrency(want)) {
    throw new BillingError(400, 'INVALID_CURRENCY', 'currency must be INR or USD');
  }
  if (owner.billingCurrency) {
    if (want && want !== owner.billingCurrency) {
      throw new BillingError(409, 'CURRENCY_LOCKED', `This workspace is billed in ${owner.billingCurrency}. Contact support to change it.`, { billingCurrency: owner.billingCurrency });
    }
    return owner.billingCurrency;
  }
  return (want as BillingCurrency | undefined) || suggestedCurrencyFor(owner);
}

/** GST applies to this buyer? Indian billing country → yes (any currency); elsewhere → export (0%). */
export function gstFor(owner: IUser, currency: BillingCurrency): boolean {
  const country = buyerDetails(owner).country;
  return country ? isIndia(country) : currency === 'INR';
}

export function ownerActor(id: Id) { return `owner:${id}`; }
export function superadminActor(id: Id) { return `superadmin:${id}`; }

export async function audit(entry: {
  workspaceId?: Id; actor: string; action: string; targetType?: string; targetId?: string; before?: any; after?: any; note?: string;
}): Promise<void> {
  try {
    await BillingAuditLog.create(entry);
  } catch (err) {
    console.error('[billing] audit log write failed', err);
  }
}

export function pushHistory(sub: ISubscription, to: string, reason: string, actor = 'system'): void {
  if (sub.status !== to) sub.history.push({ at: new Date(), from: sub.status, to, reason, actor } as any);
  sub.status = to as ISubscription['status'];
}

/**
 * In-app notification to the workspace owner, mirrored to email through the
 * locked "Subscriptions and payments" category (config/emailNotifications.ts,
 * module 'billing'). Platform emails are never charged credits.
 */
export async function notifyOwner(workspaceId: Id, event: string, title: string, message: string, link = '/dashboard/billing'): Promise<void> {
  try {
    const { createActivityNotification } = await import('../notificationService');
    await createActivityNotification({
      workspaceId: String(workspaceId),
      baseRecipientIds: [String(workspaceId)],
      module: 'billing' as any,
      entityId: String(workspaceId),
      event,
      title,
      message,
      link,
    });
  } catch (err) {
    console.error(`[billing] notification ${event} failed`, err);
  }
}

/** Recompute the User.billing cache and drop the entitlement cache. Call after every subscription change. */
export async function refreshBillingCache(workspaceId: Id): Promise<void> {
  invalidateEntitlements(workspaceId);
  const ent = await getEntitlements(workspaceId, { fresh: true });
  const live = await Subscription.findOne({ workspaceId, isExtra: { $ne: true }, status: { $in: LIVE_SUBSCRIPTION_STATUSES.filter((s) => s !== 'incomplete') } }).sort({ createdAt: -1 });
  const fields: Record<string, unknown> = {
    'billing.plan': ent.tier,
    'billing.status': live?.status || (ent.state === 'expired' ? 'expired' : 'free'),
    'billing.subscriptionId': live ? String(live._id) : undefined,
    'billing.gateway': live?.gateway,
    'billing.interval': live?.interval,
    'billing.trialEnd': live?.trialEnd,
    'billing.currentPeriodEnd': live?.currentPeriodEnd,
    'billing.graceEndsAt': live?.graceEndsAt,
    'billing.cancelAtPeriodEnd': !!live?.cancelAtPeriodEnd,
  };
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) $unset[k] = 1; else $set[k] = v;
  }
  await User.updateOne({ _id: workspaceId }, Object.keys($unset).length ? { $set, $unset } : { $set });
  // The billing currency locks the first time a plan actually runs (trial, paid, or prepaid paid) —
  // an abandoned checkout in another currency doesn't lock it.
  if (live && live.currency) await User.updateOne({ _id: workspaceId, billingCurrency: { $exists: false } }, { $set: { billingCurrency: live.currency } });
}

export function money(minor: number, currency: string): string {
  const v = (Math.round(minor) / 100).toLocaleString(currency === 'INR' ? 'en-IN' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency === 'INR' ? `₹${v}` : `$${v}`;
}

export function day(d?: Date): string {
  return d ? d.toISOString().slice(0, 10) : '';
}
