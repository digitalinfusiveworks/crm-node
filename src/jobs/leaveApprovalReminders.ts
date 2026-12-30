import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import LeaveRequest from '../models/LeaveRequest';
import { createActivityNotification } from '../services/notificationService';
import { leaveApproverIds } from '../services/leaveApprovers';
import { startOfISTDay, istDateKey } from '../utils/istDate';

const STOP_AFTER_DAYS = 30; // don't nag for ever about a long-past request

/**
 * Reminds the approvers about every leave request still pending from before today. At most once a day per
 * request (claimed on the record, so restarts and several instances don't repeat it). In-app only, so it
 * never spends email credits.
 */
export async function sendLeaveApprovalReminders(now = new Date()): Promise<number> {
  const today = startOfISTDay(now);
  const todayKey = istDateKey(today);
  const oldest = new Date(today.getTime() - STOP_AFTER_DAYS * 86_400_000);

  const pending = await LeaveRequest.find({
    status: 'pending', createdAt: { $lt: today }, startDate: { $gte: oldest },
  });

  let sent = 0;
  for (const r of pending) {
    if (await isSwitchedOff(r.workspaceId, 'hrms.attendance.leave')) continue;
    const claimed = await LeaveRequest.findOneAndUpdate(
      { _id: r._id, status: 'pending', lastReminderOn: { $ne: todayKey } },
      { $set: { lastReminderOn: todayKey } },
    );
    if (!claimed) continue;
    try {
      const from = istDateKey(r.startDate);
      await createActivityNotification({
        workspaceId: String(r.workspaceId),
        baseRecipientIds: await leaveApproverIds(String(r.workspaceId), r.reviewerId, String(r.requestedBy)),
        module: 'leaveRequest',
        entityId: String(r._id),
        event: 'reminder',
        title: 'Leave request still pending',
        message: `A leave request for ${r.totalDays} day(s) from ${from} is still waiting for approval`,
        link: `/dashboard/leave?openId=${r._id}`,
        emailCopy: false,
      });
      sent++;
    } catch (err) {
      console.error(`[leaveApprovalReminders] request ${r._id}:`, err);
    }
  }
  return sent;
}

export function startLeaveApprovalReminderJob(): void {
  cron.schedule('30 9 * * *', () => {
    sendLeaveApprovalReminders()
      .then((n) => console.log(`[leaveApprovalReminders] sent ${n} reminder(s)`))
      .catch((err) => console.error('[leaveApprovalReminders] failed:', err));
  }, { timezone: 'Asia/Kolkata' });
  console.log('[leaveApprovalReminders] Scheduled: runs daily @ 09:30 IST');
}
