/**
 * Card-less free trial.
 *
 * A visitor builds a MONTHLY plan on /pricing, registers and logs in — the trial starts right then, with no
 * payment method: the chosen seats and modules, Base-tier usage, for the tier's `trialDays` (30 by default).
 * Nothing is charged and nothing renews. When the trial ends the workspace goes back to Free until a plan is
 * bought (Billing → Buy premium plan). Buying a plan ends the trial at once (prepaid: paymentEffects replaces it;
 * monthly: recurringEngine books the new plan to start now and runJob activates it).
 *
 * One trial per workspace (`billing.trialUsedAt`), same rule as the mandate-based trial.
 */
import mongoose from 'mongoose';
import Subscription, { ISubscription } from '../../models/Subscription';
import User from '../../models/User';
import { BillingError, loadOwner, billingCurrencyFor, gstFor, pushHistory, notifyOwner, refreshBillingCache, audit, day } from './billingSupport';
import { quotePurchase, isTrialEligible, catalogueFor } from './catalogService';
import { getPricingSettings, freeTrialOf } from './pricingSettings';
import { invalidateAllEntitlements, seatsUsed } from '../entitlementService';
import { disabledModules } from './moduleSwitch';
import { MODULE_KEYS } from '../../config/billingModules';
import { snapshotFromQuote, liveSubscription, assertSeatsCoverTeam } from './subscriptionCommon';
import { describeSnapshot } from './paymentEffects';
import { taxFor } from './pricing';

type Id = string | mongoose.Types.ObjectId;
const DAY = 86_400_000;

export interface StartFreeTrialInput {
  tierCode?: string | null;
  modules: unknown;
  seats: unknown;
  currency?: unknown;
  configurationId?: string;
}

/** The modules a trial opens: the ticked ones (every module when none are ticked), minus any switched off for the platform. Pure. */
export function pickTrialModules(ticked: readonly string[] | undefined, switchedOff: readonly string[]): string[] {
  return (MODULE_KEYS as readonly string[]).filter((k) => !switchedOff.includes(k) && (!ticked || ticked.includes(k)));
}

/**
 * Bring every RUNNING card-less trial up to the SuperAdmin's current free-trial seats and modules, so a change in
 * Pricing → Free trial reaches people already on trial. Trial end dates don't move. A trial is never cut below the people
 * already holding a seat in it. Credits need no copy: they are
 * read live. Modules switched off for the whole platform are also filtered live, so they are not removed here.
 * Does nothing until a free-trial setting has been saved. Safe to run repeatedly. Returns how many trials changed.
 */
export async function syncRunningTrials(actor = 'system', now = new Date()): Promise<number> {
  const settings = await getPricingSettings(true);
  if (!settings.freeTrial?.seats) return 0;
  const cfg = freeTrialOf(settings);
  const modules = pickTrialModules(cfg.modules, []);
  const configured = Math.min(settings.maxSeats || 500, Math.max(settings.minSeats || 1, cfg.seats));
  const subs = await Subscription.find({ status: 'trialing', cardlessTrial: true, trialEnd: { $gt: now } });
  let n = 0;
  for (const sub of subs) {
    const have = sub.modules || [];
    // Never cut a trial below the people who already hold a seat: the newest members would be locked out
    // (SEAT_LIMIT_REACHED at sign-in). A workspace bigger than the configured seats keeps its headcount.
    const seats = Math.max(configured, await seatsUsed(sub.workspaceId));
    if (sub.seats === seats && have.length === modules.length && modules.every((m) => have.includes(m))) continue;
    try {
      sub.seats = seats;
      sub.modules = [...modules];
      sub.history.push({ at: now, from: sub.status, to: sub.status, reason: 'free_trial_settings_synced', actor });
      await sub.save();
      await refreshBillingCache(sub.workspaceId);
      n += 1;
    } catch (err) {
      console.error('[trial] could not apply the free-trial settings to', String(sub.workspaceId), err);
    }
  }
  invalidateAllEntitlements(); // credit-only changes too
  return n;
}

/** Is this a trial that never had a payment method? */
export function isCardlessTrial(sub: Pick<ISubscription, 'status' | 'cardlessTrial'> | null | undefined): boolean {
  return !!sub && sub.status === 'trialing' && !!sub.cardlessTrial;
}

/** Start the card-less trial for a workspace. 409 when it already has a plan or has used its trial. */
export async function startFreeTrial(workspaceId: Id, actor: string, input: StartFreeTrialInput) {
  const owner = await loadOwner(workspaceId);
  const currency = billingCurrencyFor(owner, input.currency);
  const gst = gstFor(owner, currency);

  const live = await liveSubscription(workspaceId, ['trialing', 'active', 'past_due', 'incomplete']);
  if (live && live.status !== 'incomplete') {
    throw new BillingError(409, 'ALREADY_SUBSCRIBED', live.status === 'trialing' ? 'Your free trial is already running' : 'This workspace already has a plan');
  }

  // A trial gets what the SuperAdmin set for every trial (Pricing → Free trial): that many seats in total, the owner included,
  // and the ticked modules (all modules on sale when none are ticked). What the visitor built on the calculator is kept for buying later.
  const settings = await getPricingSettings();
  const trialCfg = freeTrialOf(settings);
  const catalogue = await catalogueFor(currency);
  const sellable = catalogue.modules.filter((m: any) => m.purchasable).map((m: any) => m.key as string);
  // Every module that is switched on for the platform is in the trial (ticked ones only, when the SuperAdmin ticked some), whether or not it has a price yet:
  // a trial is free. Only the modules that have a price are used for the "what it costs after the trial" quote.
  const switchedOff = await disabledModules();
  const trialModules = pickTrialModules(trialCfg.modules, switchedOff);
  const pricedTrialModules = trialModules.filter((k) => sellable.includes(k));
  const useDefaults = pricedTrialModules.length > 0;
  const trialSeats = Math.min(settings.maxSeats || 500, Math.max(settings.minSeats || 1, trialCfg.seats));

  // Validate the choices exactly as a purchase would, and keep the price they would cost after the trial.
  const { quote, tierCode, modules: quotedModules, seats, plan } = await quotePurchase(workspaceId, {
    tierCode: input.tierCode, modules: useDefaults ? pricedTrialModules : input.modules, seats: useDefaults ? trialSeats : input.seats, billingType: 'recurring', currency, gst, purchase: false, trial: true,
  });
  if (!plan.trialDays || plan.trialDays <= 0) throw new BillingError(409, 'TRIAL_NOT_AVAILABLE', 'A free trial isn’t available for this plan');
  if (!(await isTrialEligible(workspaceId, owner))) {
    throw new BillingError(409, 'TRIAL_NOT_AVAILABLE', 'The free trial has already been used for this workspace — choose a plan to continue');
  }
  const modules = (useDefaults && trialModules.length ? trialModules : quotedModules) as typeof quotedModules;
  await assertSeatsCoverTeam(workspaceId, seats);

  // An abandoned checkout would hold the workspace's single live slot.
  if (live) await Subscription.updateMany({ workspaceId, status: 'incomplete' }, { $set: { status: 'cancelled', cancelReason: 'checkout_abandoned', endedAt: new Date() } });

  const now = new Date();
  const trialEnd = new Date(now.getTime() + plan.trialDays * DAY);
  const snapshot = snapshotFromQuote(quote, { configurationId: input.configurationId });
  const recurring = quote.recurring || taxFor(quote.monthlyMinor, gst);

  let sub: ISubscription;
  try {
    sub = await Subscription.create({
      workspaceId,
      billingType: 'recurring',
      engine: 'ours',
      planCode: tierCode,
      modules,
      seats,
      termMonths: 1,
      priceSnapshot: snapshot,
      interval: 'month',
      currency,
      amountMinor: recurring.taxableMinor,
      taxMinor: recurring.taxMinor,
      totalMinor: recurring.totalMinor,
      gateway: 'manual',
      status: 'trialing',
      cardlessTrial: true,
      trialStart: now,
      trialEnd,
      currentPeriodStart: now,
      currentPeriodEnd: trialEnd,
      renewalMode: 'manual',
      history: [{ at: now, to: 'trialing', reason: 'free_trial_started', actor }],
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new BillingError(409, 'ALREADY_SUBSCRIBED', 'This workspace already has a plan or a checkout in progress');
    throw err;
  }
  await User.updateOne({ _id: workspaceId }, { $set: { 'billing.trialUsedAt': now } });
  await audit({ workspaceId, actor, action: 'subscription.free_trial_started', targetType: 'Subscription', targetId: String(sub._id), after: { tierCode, modules, seats, trialEnd, configurationId: input.configurationId } });
  await notifyOwner(workspaceId, 'trial-started', 'Your free trial has started',
    `Your ${describeSnapshot(snapshot)} trial is active until ${day(trialEnd)}. No payment is needed. Buy a plan from Billing any time to keep going after that.`);
  await refreshBillingCache(workspaceId);
  return {
    subscriptionId: String(sub._id),
    status: sub.status,
    trial: { days: plan.trialDays, startsAt: now, endsAt: trialEnd, modules, seats, usageTier: 'base', cardless: true },
    quote,
  };
}

/**
 * Make sure a verified workspace has its free trial, WITHOUT depending on the browser.
 * The trial used to start only from the last sign-up screen (pages/auth/Complete.jsx), so anyone who
 * took "Go to dashboard" on the verified screen, closed the tab, or whose call failed stayed on Free
 * ("Client Management isn't included in the Free Forever plan"). Safe to call any number of times:
 * 409s (already subscribed / trial used) are the normal "nothing to do" answer. Never throws.
 */
export async function ensureSignupTrial(workspaceId: Id, actor = 'system:signup'): Promise<'started' | 'skipped' | 'failed'> {
  try {
    await startFreeTrial(workspaceId, actor, { modules: undefined, seats: undefined });
    return 'started';
  } catch (err) {
    if (err instanceof BillingError && err.code === 'ALREADY_SUBSCRIBED') return 'skipped';
    // e.g. TRIAL_NOT_AVAILABLE (already used / plan has no trialDays), MODULES_REQUIRED, SEAT_PRICE_NOT_SET: a config problem worth seeing in the logs.
    console.error('[trial] could not start the signup trial for', String(workspaceId), err);
    return 'failed';
  }
}

/** Trials with no payment method whose days are up → the workspace goes back to Free (data kept). */
export async function runCardlessTrialExpiry(now = new Date()): Promise<number> {
  const due = await Subscription.find({ status: 'trialing', cardlessTrial: true, trialEnd: { $lte: now } }).limit(500);
  let n = 0;
  for (const sub of due) {
    try {
      pushHistory(sub, 'expired', 'free_trial_ended', 'system');
      sub.endedAt = now;
      sub.nextChargeAt = undefined;
      await sub.save();
      await notifyOwner(sub.workspaceId, 'trial-ended', 'Your free trial has ended',
        'Your workspace is now on Free. Your data is safe — buy a plan from Billing to unlock your modules again.', '/dashboard/billing?action=choose-plan');
      await refreshBillingCache(sub.workspaceId);
      n += 1;
    } catch (err) {
      console.error('[billingJobs] cardless trial expiry failed', err);
    }
  }
  return n;
}

/** "Your trial ends in N days" nudges for card-less trials (the shared job skips them: there is no charge to warn about). */
export async function runCardlessTrialNotices(now = new Date(), noticeDays = 3): Promise<number> {
  const soon = new Date(now.getTime() + noticeDays * DAY);
  const subs = await Subscription.find({ status: 'trialing', cardlessTrial: true, trialNoticeSentAt: { $exists: false }, trialEnd: { $lte: soon, $gt: now } }).limit(500);
  let n = 0;
  for (const sub of subs) {
    try {
      await notifyOwner(sub.workspaceId, 'trial-ending', 'Your free trial ends soon',
        `Your free trial ends on ${day(sub.trialEnd)}. Buy a plan from Billing to keep your modules, seats and data access without a break.`, '/dashboard/billing?action=choose-plan');
      sub.trialNoticeSentAt = now;
      await sub.save();
      n += 1;
    } catch (err) {
      console.error('[billingJobs] cardless trial notice failed', err);
    }
  }
  return n;
}
