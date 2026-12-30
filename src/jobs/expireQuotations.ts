import cron from 'node-cron';
import Quotation from '../models/Quotation';

/**
 * Quotation auto-expiry job — runs every hour.
 *
 * Any quotation still in Sent/Viewed whose validUntil has passed is moved
 * to Expired (spec §4 "System should automatically identify expired
 * quotations where appropriate"). This is a backstop for quotations nobody
 * happens to open in the CRM — controllers/quotations.ts also does the
 * same check inline on list/get so the status is correct immediately for
 * anyone actively looking, without waiting for the next hourly tick.
 */
export function startQuotationExpiryJob(): void {
  cron.schedule('0 * * * *', async () => {
    console.log('[expireQuotations] Running quotation auto-expiry job...');
    try {
      const result = await Quotation.updateMany(
        { status: { $in: ['Sent', 'Viewed'] }, validUntil: { $lt: new Date() } },
        {
          $set: { status: 'Expired', expiredAt: new Date() },
          $push: { auditTrail: { at: new Date(), action: 'expired', actor: 'System' } },
        }
      );
      console.log(`[expireQuotations] Expired ${result.modifiedCount} quotation(s).`);
    } catch (err) {
      console.error('[expireQuotations] Job failed:', err);
    }
  });
}
