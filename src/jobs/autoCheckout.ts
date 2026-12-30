import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import Attendance from '../models/Attendance';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { startOfISTDay, endOfISTDay, istDateKey, istDateTimeFromKey } from '../utils/istDate';
import { createActivityNotification } from '../services/notificationService';
import { leaveApproverIds } from '../services/leaveApprovers';
import { stopAutoTimersForMember } from '../services/autoTimer';
import { isNightShift } from '../services/availability';
import { computeDayStatus, DEFAULT_ATTENDANCE_SETTINGS, AttendanceThresholds } from '../utils/attendanceStatus';

/**
 * Auto-checkout job — runs every day at 23:59:59 IST.
 *
 * Any team member who checked in but never checked out gets their
 * check-out set to 23:59:59 IST of that same day, isAutoCheckout = true,
 * and hoursWorked calculated from their check-in time.
 */
export function startAutoCheckoutJob(): void {
  cron.schedule('59 23 * * *', async () => {
    console.log('[autoCheckout] Running auto-checkout job...');
    try {
      const now   = new Date();
      // Start/end of today, in IST — same bucket check-in/check-out write to.
      const today = startOfISTDay(now);
      const eod   = endOfISTDay(now);

      const uncheckedOut = await Attendance.find({ date: today, checkOut: { $exists: false } });

      if (uncheckedOut.length === 0) {
        console.log('[autoCheckout] No open records — nothing to do.');
        return;
      }

      let count = 0;
      // Cache attendanceSettings per workspace — this job can span many workspaces.
      const settingsCache = new Map<string, AttendanceThresholds>();

      for (const record of uncheckedOut) {
        const hours = Math.round(
          ((eod.getTime() - record.checkIn.getTime()) / 3_600_000) * 100
        ) / 100;

        record.checkOut        = eod;
        record.hoursWorked     = hours;
        record.isAutoCheckout  = true;
        record.requiresReview  = true;
        record.correctionStatus = 'none';

        const wsId = String(record.workspaceId);
        let settings = settingsCache.get(wsId);
        if (!settings) {
          const owner = await User.findById(wsId).select('attendanceSettings');
          settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
          settingsCache.set(wsId, settings);
        }
        record.dayStatus = computeDayStatus(hours, settings);

        await record.save();
        count++;

        // The task clock stops at shift end, not 23:59. A night shift carries on (sweepAutoTimers ends it).
        if (!isNightShift(record.shiftSnapshot)) {
          const shiftEnd = record.shiftSnapshot?.endTime ? istDateTimeFromKey(istDateKey(record.date), record.shiftSnapshot.endTime) : eod;
          await stopAutoTimersForMember(record.teamMemberId, shiftEnd, 'auto_checkout');
        }

        // These hours are a guess, so tell the person and whoever can set the real ones.
        try {
          if (await isSwitchedOff(wsId, 'hrms.attendance.attendance')) continue; // still closed off, nobody is told
          const memberId = String(record.teamMemberId);
          const member = memberId === wsId ? null : await TeamMember.findById(memberId).select('reportingManager');
          await createActivityNotification({
            workspaceId: wsId,
            actorId: wsId,
            baseRecipientIds: [...new Set([memberId, ...await leaveApproverIds(wsId, member?.reportingManager, '')])],
            module: 'attendanceCorrection',
            entityId: String(record._id),
            event: 'needs_review',
            title: 'Attendance needs review: no check-out',
            message: `No check-out was recorded on ${istDateKey(today)}. The day is not counted until the times are confirmed.`,
            link: '/dashboard/attendance',
            emailCopy: false,
          });
        } catch (notifyErr) {
          console.error('[autoCheckout] notification failed (check-out itself saved):', notifyErr);
        }
      }

      console.log(`[autoCheckout] Auto-checked out ${count} member(s).`);
    } catch (err) {
      console.error('[autoCheckout] Job failed:', err);
    }
  }, { timezone: 'Asia/Kolkata' });

  console.log('[autoCheckout] Scheduled: runs daily at 23:59 IST');
}
