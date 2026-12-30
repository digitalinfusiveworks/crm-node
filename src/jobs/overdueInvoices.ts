import cron from 'node-cron';
import Invoice from '../models/Invoice';
import { financeToday } from '../services/finance/dates';

/**
 * Invoice auto-overdue job — runs every hour.
 *
 * Any invoice still Sent/Viewed/Partially Paid whose dueDate has passed
 * with amountDue > 0 is moved to Overdue (spec §10). Backstop for invoices
 * nobody happens to open in the CRM — controllers/invoices.ts also runs
 * the same check inline on list/get for immediate correctness when someone
 * is actively looking.
 */
export function startInvoiceOverdueJob(): void {
  cron.schedule('5 * * * *', async () => {
    console.log('[overdueInvoices] Running invoice auto-overdue job...');
    try {
      const candidates = { status: { $in: ['Sent', 'Viewed', 'Partially Paid'] as const }, amountDue: { $gt: 0 } };
      const workspaces = await Invoice.distinct('workspaceId', candidates);
      let updated = 0;
      for (const workspaceId of workspaces) {
        const day = new Date(await financeToday(workspaceId));
        const result = await Invoice.updateMany(
          { ...candidates, workspaceId, dueDate: { $lt: day } },
          {
            $set: { status: 'Overdue' },
            $push: { auditTrail: { at: new Date(), action: 'overdue', actor: 'System' } },
          }
        );
        updated += result.modifiedCount;
      }
      console.log(`[overdueInvoices] Marked ${updated} invoice(s) overdue.`);
    } catch (err) {
      console.error('[overdueInvoices] Job failed:', err);
    }
  });
}
