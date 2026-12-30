import cron from 'node-cron';
import { creditMonthlyLeave } from '../services/leaveAccrualService';
import { istYearMonth } from '../utils/istDate';

/**
 * Monthly leave credit (casual, sick, earned and any other "monthly" type) — 00:05 IST on the 1st,
 * after the Jan-1 reset. Also runs at boot and every night (leaveBalanceRepair) so a restart at the
 * wrong moment never loses a month; repeats are no-ops.
 */
export async function runMonthlyLeaveCredit(): Promise<void> {
  const { year, month } = istYearMonth(new Date());
  const label = `${year}-${String(month + 1).padStart(2, '0')}`;
  try {
    const credited = await creditMonthlyLeave();
    console.log(`[leaveAccrual] ${label}: credited ${credited} balance(s).`);
  } catch (err) {
    console.error(`[leaveAccrual] ${label} failed:`, err);
  }
}

export function startLeaveAccrualJob(): void {
  void runMonthlyLeaveCredit();
  cron.schedule('5 0 1 * *', () => { void runMonthlyLeaveCredit(); }, { timezone: 'Asia/Kolkata' });
  console.log('[leaveAccrual] Scheduled: runs monthly on day 1 @ 00:05 IST (plus a startup catch-up check)');
}
