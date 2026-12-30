import cron from 'node-cron';
import { dispatchDuePartnerEvents, isPartnerBillingConfigured } from '../services/partnerBillingService';

// Every 5 minutes: deliver billing events to the partner service that
// weren't delivered immediately (partner service down, or the workspace's
// referral attribution hadn't completed yet).
export function startPartnerBillingRetryJob(): void {
  let running = false;
  cron.schedule('*/5 * * * *', async () => {
    if (running || !isPartnerBillingConfigured()) return;
    running = true;
    try {
      const n = await dispatchDuePartnerEvents();
      if (n) console.log(`[partnerBillingRetry] processed ${n} workspace queue(s)`);
    } catch (err) {
      console.error('[partnerBillingRetry] Job failed:', err);
    } finally {
      running = false;
    }
  });
}
