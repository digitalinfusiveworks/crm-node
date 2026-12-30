import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import TeamMember   from '../models/TeamMember';
import Attendance   from '../models/Attendance';
import LeaveRequest from '../models/LeaveRequest';
import LeaveType    from '../models/LeaveType';
import User from '../models/User';
import { resolveShift } from '../controllers/shift';
import { computeShortfallDeduction, DEFAULT_ATTENDANCE_SETTINGS, AttendanceThresholds } from '../utils/attendanceStatus';
import { requiredHoursOnDay } from '../services/wfhDay';
import { startOfISTDay, istWeekday, istDateKey } from '../utils/istDate';
import { getHolidayOn } from '../services/holidayService';
import { applyDeduction } from '../services/autoDeductions';
import { returnLeaveForWorkedDay } from '../services/workedLeave';

// ─── Helpers ─────────────────────────────────────────────────────────────────
// "today"/"yesterday" bucketing uses the shared IST helper (../utils/istDate.ts)
// so it lines up with the instants attendance.ts actually writes.
//
// The deduction amount itself is NOT a fixed step table (it used to be:
// <4h -> 0.5 day, 4-8h -> 0.25 day) — it's computeShortHoursDeduction() from
// utils/attendanceStatus.ts, which scales continuously with how far short of
// the workspace's minimumPresentHours the member fell. See that file for the
// formula; it's shared with checkOut()/autoCheckout.ts so the deduction and
// the Attendance.dayStatus classification are derived from the same inputs.

// ─── Job ──────────────────────────────────────────────────────────────────────

/**
 * Daily Earned Leave auto-deduction job — runs at 00:10 IST, just after the
 * auto-checkout job (23:59:59 IST) has finalized the previous day's attendance.
 *
 * For "yesterday", for every active team member:
 *   - No deduction if an approved leave request (incl. LWP) covers the date; leave is returned if they worked.
 *   - Skip entirely if it's a workspace holiday, or not a working day per their shift.
 *   - No attendance record at all → unapproved absence → deduct 1.0 day.
 *   - Attendance record exists:
 *       - Deduct computeShortfallDeduction(hoursWorked, requiredHours, minimumPresentHours)
 *         — a proportional amount, not a fixed tier; 0 once requiredHours is met. requiredHours is
 *         the full day, except on a day with ONE approved half-day WFH, where it is minimumHalfDayHours.
 * All deductions are capped at the member's remaining Earned Leave balance
 * (never goes negative) and logged once per member/day for auditability.
 */
export function startLeaveAutoDeductionJob(): void {
  // "10 0 * * *" = 00:10 IST every day
  cron.schedule('10 0 * * *', async () => {
    const now       = new Date();
    const today     = startOfISTDay(now);
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);

    console.log(`[leaveAutoDeduction] Processing ${istDateKey(yesterday)}...`);

    try {
      const members = await TeamMember.find({ status: 'active' });
      const earnedLeaveTypeCache = new Map<string, any>();
      const attendanceSettingsCache = new Map<string, AttendanceThresholds>();
      const holidayCache = new Map<string, boolean>();

      let processed = 0;
      for (const member of members) {
        const workspaceId = String(member.invitedBy);
        // With Attendance switched off nobody can check in, so nobody may be counted absent.
        if (await isSwitchedOff(workspaceId, 'hrms.attendance.attendance')) continue;

        // Resolve (and cache) this workspace's Earned Leave type
        let earnedLeaveType = earnedLeaveTypeCache.get(workspaceId);
        if (earnedLeaveType === undefined) {
          earnedLeaveType = await LeaveType.findOne({ workspaceId, isSystemDefault: true });
          earnedLeaveTypeCache.set(workspaceId, earnedLeaveType ?? null);
        }
        if (!earnedLeaveType) continue; // workspace has no Earned Leave type — nothing to deduct from

        // A holiday is not a working day — nobody is absent on it, so nothing is deducted.
        let isHoliday = holidayCache.get(workspaceId);
        if (isHoliday === undefined) {
          isHoliday = !!(await getHolidayOn(workspaceId, yesterday));
          holidayCache.set(workspaceId, isHoliday);
        }
        if (isHoliday) continue;

        // Resolve (and cache) this workspace's attendance policy
        let attendanceSettings = attendanceSettingsCache.get(workspaceId);
        if (!attendanceSettings) {
          const owner = await User.findById(workspaceId).select('attendanceSettings');
          attendanceSettings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
          attendanceSettingsCache.set(workspaceId, attendanceSettings);
        }

        // Skip if an approved leave (or LWP) covers this date
        const onApprovedLeave = await LeaveRequest.findOne({
          requestedBy: member._id,
          status:      'approved',
          startDate:   { $lte: yesterday },
          endDate:     { $gte: yesterday },
        });
        if (onApprovedLeave) {
          // Came in anyway: give the leave back for the hours worked.
          try {
            await returnLeaveForWorkedDay(workspaceId, String(member._id), yesterday);
          } catch (workedErr) {
            console.error(`[leaveAutoDeduction] could not return worked leave for ${member._id}:`, workedErr);
          }
          continue;
        }

        // Skip if it's not a working day for this member's shift
        const shift = await resolveShift(String(member._id), workspaceId);
        const workDays: number[] = (shift as any).workDays ?? [1, 2, 3, 4, 5];
        if (!workDays.includes(istWeekday(yesterday))) continue;

        const attendance = await Attendance.findOne({ teamMemberId: member._id, date: yesterday });

        if (!attendance) {
          // Unapproved absence — a full day, unless the only thing approved was ONE half-day WFH
          // (then only that half was owed).
          const { requiredHours: owed } = await requiredHoursOnDay(member._id, yesterday, attendanceSettings);
          await applyDeduction(
            workspaceId, String(member._id), yesterday, 'absent',
            computeShortfallDeduction(0, owed, attendanceSettings.minimumPresentHours), undefined,
            String(earnedLeaveType._id)
          );
          processed++;
          continue;
        }

        const hoursWorked = attendance.hoursWorked ?? 0;
        // Half a day's hours only for a single half-day WFH; otherwise the full day.
        const { requiredHours } = await requiredHoursOnDay(member._id, yesterday, attendanceSettings);
        const amount = computeShortfallDeduction(hoursWorked, requiredHours, attendanceSettings.minimumPresentHours);

        if (amount > 0) {
          await applyDeduction(
            workspaceId, String(member._id), yesterday,
            hoursWorked === 0 ? 'absent' : 'short_hours',
            amount, hoursWorked,
            String(earnedLeaveType._id)
          );
          processed++;
        }
      }

      console.log(`[leaveAutoDeduction] Done — evaluated ${members.length} member(s), ${processed} deduction(s) applied/logged.`);
    } catch (err) {
      console.error('[leaveAutoDeduction] Job failed:', err);
    }
  }, { timezone: 'Asia/Kolkata' });

  console.log('[leaveAutoDeduction] Scheduled: runs daily @ 00:10 IST');
}
