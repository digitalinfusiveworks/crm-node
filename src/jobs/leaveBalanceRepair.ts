import cron from 'node-cron';
import { repairMissingLeaveBalances } from '../services/leaveBalanceService';
import { runMonthlyLeaveCredit } from './leaveAccrual';

/**
 * Safety net for leave balances.
 *
 * Creates any LeaveBalance record that is missing for the current year
 * (member x active leave type). It only inserts what is missing and never
 * edits an existing balance, so it is safe to run at any time.
 *
 * - Called once, awaited, at server start (index.ts) — BEFORE the accrual job
 *   starts, so the two never race on the same record.
 * - Then runs every night at 02:00 IST, clear of the Jan-1 00:01 reset and the
 *   monthly 00:05 accrual.
 */
export async function runLeaveBalanceRepair(): Promise<void> {
  try {
    const { workspaces, created } = await repairMissingLeaveBalances();
    console.log(`[leaveBalanceRepair] checked ${workspaces} workspace(s) — created ${created} missing balance(s).`);
  } catch (err) {
    console.error('[leaveBalanceRepair] failed:', err);
  }
}

export function startLeaveBalanceRepairJob(): void {
  cron.schedule('0 2 * * *', () => {
    void runLeaveBalanceRepair().then(runMonthlyLeaveCredit); // catch up anyone missed on the 1st
  }, { timezone: 'Asia/Kolkata' });

  console.log('[leaveBalanceRepair] Scheduled: nightly @ 02:00 IST (plus a check at startup)');
}
