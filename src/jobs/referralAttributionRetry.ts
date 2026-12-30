import cron from 'node-cron';
import User from '../models/User';
import { attributeReferralForUser, isAffiliateConfigured, MAX_REFERRAL_ATTEMPTS } from '../services/affiliateService';

/**
 * Referral attribution retry — runs every 15 minutes.
 *
 * Signup attribution is fire-and-forget at email verification (see
 * verifyOtp in controllers/auth.ts). This job finishes anything that didn't
 * complete: verified users whose referral is still 'pending' (the first call
 * never ran or the process restarted mid-call) or 'failed' (partner service
 * unreachable). Each is retried up to MAX_REFERRAL_ATTEMPTS times. Safe to
 * overlap with an in-flight call: the partner service is idempotent per
 * workspace.
 */
export function startReferralAttributionRetryJob(): void {
  cron.schedule('*/15 * * * *', async () => {
    if (!isAffiliateConfigured()) return;
    try {
      const staleBefore = new Date(Date.now() - 5 * 60 * 1000);
      const users = await User.find({
        isVerified: true,
        'referral.code': { $exists: true, $ne: null },
        'referral.status': { $in: ['pending', 'failed'] },
        'referral.attempts': { $lt: MAX_REFERRAL_ATTEMPTS },
        $or: [{ 'referral.lastAttemptAt': { $exists: false } }, { 'referral.lastAttemptAt': { $lt: staleBefore } }],
      })
        .select('_id')
        .limit(100)
        .lean();
      if (!users.length) return;

      let attributed = 0;
      for (const u of users) {
        const outcome = await attributeReferralForUser(String(u._id));
        if (outcome?.status === 'attributed') attributed += 1;
      }
      console.log(`[referralRetry] retried ${users.length} referral(s), ${attributed} attributed`);
    } catch (err) {
      console.error('[referralRetry] Job failed:', err);
    }
  });
}
