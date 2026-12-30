import cron from 'node-cron';
import LeaveType    from '../models/LeaveType';
import LeaveBalance from '../models/LeaveBalance';
import TeamMember   from '../models/TeamMember';
import { istYearMonth } from '../utils/istDate';
import { initialAllocation } from '../services/leaveBalanceService';

/**
 * Runs at 00:01 IST on January 1st every year.
 * For each workspace × leave type × active member:
 *   - If allowRollover: new balance gets carriedOver = remaining from previous year
 *   - Else: carriedOver = 0
 *   - allocated = leaveType.daysPerYear, used = 0
 */
export function startLeaveBalanceResetJob(): void {
  // "1 0 1 1 *" = 00:01 on Jan 1
  cron.schedule('1 0 1 1 *', async () => {
    const now     = new Date();
    const newYear = istYearMonth(now).year;
    const oldYear = newYear - 1;

    console.log(`[leaveBalanceReset] Running year-end rollover: ${oldYear} → ${newYear}`);

    try {
      // Get all active leave types across all workspaces
      const leaveTypes = await LeaveType.find({ isActive: true });

      for (const lt of leaveTypes) {
        // Get all active members in this workspace
        const members = await TeamMember.find({
          invitedBy: lt.workspaceId,
          status:    'active',
        }).select('_id');

        for (const member of members) {
          // Find last year's balance (if any)
          const prevBalance = await LeaveBalance.findOne({
            teamMemberId: member._id,
            leaveTypeId:  lt._id,
            year:         oldYear,
          });

          let carriedOver = 0;
          if (lt.allowRollover && prevBalance) {
            const prevRemaining = prevBalance.allocated + prevBalance.carriedOver - prevBalance.used;
            carriedOver = Math.max(0, prevRemaining);
          }

          // Monthly types start at 0 and build up through the monthly credit.
          const allocated = initialAllocation(lt);

          // Upsert new year's balance
          await LeaveBalance.findOneAndUpdate(
            { teamMemberId: member._id, leaveTypeId: lt._id, year: newYear },
            {
              $setOnInsert: {
                workspaceId:  lt.workspaceId,
                teamMemberId: member._id,
                leaveTypeId:  lt._id,
                year:         newYear,
              },
              $set: {
                allocated,
                carriedOver,
                used:        0,
                accrualMonthsCredited: [],
              },
            },
            { upsert: true }
          );
        }
      }

      console.log(`[leaveBalanceReset] Done — balances reset for ${newYear}`);
    } catch (err) {
      console.error('[leaveBalanceReset] Error during year-end reset:', err);
    }
  }, { timezone: 'Asia/Kolkata' });

  console.log('[leaveBalanceReset] Year-end balance reset job scheduled (Jan 1 @ 00:01 IST)');
}
