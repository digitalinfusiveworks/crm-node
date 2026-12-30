import cron from 'node-cron';
import {
  runPeriodEnd, runTrialEndingNotices, runRenewalWatchdog, runDunning, runReconcile,
} from '../services/payments/subscriptionService';
import { runChargeScheduler } from '../services/payments/recurringEngine';
import { runCardlessTrialExpiry, runCardlessTrialNotices } from '../services/payments/trialService';
import { runActivateScheduled, runPrepaidExpiry } from '../services/payments/prepaidService';
import { runExtraPurchaseExpiry } from '../services/payments/extraPurchaseService';
import { processWebhookQueue } from '../services/payments/webhookQueue';
import { processOutbox } from '../services/payments/outbox';
import { withJobLogging } from '../services/errorLogService';

/**
 * SaaS billing jobs (BILLING_V2_PLAN.md). Each job is guarded against
 * overlapping runs in this process; the money-moving ones also claim their
 * work atomically in the database, so running several instances is safe.
 * Set BILLING_JOBS_DISABLED=true on instances that shouldn't run them.
 *
 * | job                  | schedule          |
 * |----------------------|-------------------|
 * | webhookWorker        | every 15 s        | durable webhook queue: lease → apply → retry / dead-letter
 * | billingOutbox        | every 30 s        | invoice PDF → S3, owner notifications (after commit)
 * | chargeScheduler      | every 15 min      | our monthly engine: pre-debit notice ≥ 24 h ahead, then charge the mandate
 * | activateScheduled    | every 15 min      | a booked plan starts when the current one ends
 * | billingReconcile     | every 15 min      | stuck checkouts / orders / charges / mandates → re-read the gateway
 * | renewalWatchdog      | hourly at :20     | a renewal that couldn't happen → past due
 * | periodEnd            | hourly at :25     | cancelled-at-period-end whose time is up → Free (mandate revoked)
 * | prepaidExpiry        | hourly at :35     | prepaid reminders 30 / 7 / 1 days, term end → 7-day grace
 * | trialEndingReminder  | 10:00 IST daily   | "first charge in 3 days" (and, for card-less trials, "your trial ends in 3 days")
 * | extraPurchaseExpiry  | hourly at :40     | extra seats / modules: reminders 7 / 1 days, term end → ended
 * | cardlessTrialExpiry  | hourly at :30     | a free trial with no payment method whose days are up → Free
 * | dunning              | 10:15 IST daily   | reminders during grace, expiry after it (paid modules locked, data kept)
 */
function guarded(name: string, fn: () => Promise<number>) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      const n = await fn();
      if (n) console.log(`[billingJobs] ${name}: ${n} handled`);
    } catch (err) {
      console.error(`[billingJobs] ${name} failed`, err);
    } finally {
      running = false;
    }
  };
}

export function startBillingJobs(): void {
  if (String(process.env.BILLING_JOBS_DISABLED || '').toLowerCase() === 'true') {
    console.log('[billingJobs] disabled by BILLING_JOBS_DISABLED');
    return;
  }
  const tz = { timezone: 'Asia/Kolkata' };
  setInterval(withJobLogging('billingJobs:webhookWorker', guarded('webhookWorker', () => processWebhookQueue())), 15_000).unref();
  setInterval(withJobLogging('billingJobs:billingOutbox', guarded('billingOutbox', () => processOutbox())), 30_000).unref();
  cron.schedule('*/15 * * * *', guarded('chargeScheduler', () => runChargeScheduler()), tz);
  cron.schedule('2-59/15 * * * *', guarded('activateScheduled', () => runActivateScheduled()), tz);
  cron.schedule('7-59/15 * * * *', guarded('billingReconcile', () => runReconcile()), tz);
  cron.schedule('20 * * * *', guarded('renewalWatchdog', () => runRenewalWatchdog()), tz);
  cron.schedule('25 * * * *', guarded('periodEnd', () => runPeriodEnd()), tz);
  cron.schedule('35 * * * *', guarded('prepaidExpiry', () => runPrepaidExpiry()), tz);
  cron.schedule('40 * * * *', guarded('extraPurchaseExpiry', () => runExtraPurchaseExpiry()), tz);
  cron.schedule('0 10 * * *', guarded('trialEndingReminder', async () => (await runTrialEndingNotices()) + (await runCardlessTrialNotices())), tz);
  cron.schedule('30 * * * *', guarded('cardlessTrialExpiry', () => runCardlessTrialExpiry()), tz);
  cron.schedule('15 10 * * *', guarded('dunning', () => runDunning()), tz);
}
