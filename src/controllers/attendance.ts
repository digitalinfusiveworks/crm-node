import { Request, Response } from 'express';
import Attendance from '../models/Attendance';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import WFHRequest from '../models/WFHRequest';
import { checkPunch } from '../services/attendancePunch';
import LeaveRequest from '../models/LeaveRequest';
import { resolveShift, DEFAULT_SHIFT, resolveCanonicalDefaultShift } from './shift';
import {
  startOfISTDay,
  istMonthRange,
  istDateKey,
  istMinutesSinceMidnight,
  istWeekday,
} from '../utils/istDate';
import { formatHoursLabel, withHoursLabel } from '../utils/formatHours';
import { computeDayShortfall, DEFAULT_ATTENDANCE_SETTINGS, AttendanceThresholds } from '../utils/attendanceStatus';
import { requiredHoursOnDay } from '../services/wfhDay';
import { halfDayWfhHours } from '../services/dayRequirements';
import { dayStatusFor, needsReview } from '../utils/dayRules';
import { getHolidayMap, getHolidayOn } from '../services/holidayService';
import { stopAutoTimersForMember, resumeAutoTimerForMember } from '../services/autoTimer';

/**
 * Breaks a set of Attendance records down by dayStatus (present/half_day/absent).
 * `pending` covers records with no dayStatus yet — still checked in today, or a
 * historical record from before dayStatus existed and not yet backfilled.
 * Additive alongside each function's existing `present`/`late` fields (kept
 * as-is for backward compatibility) — this is the accurate, hours-aware view.
 */
function dayStatusCounts(all: { dayStatus?: string | null; isAutoCheckout?: boolean; requiresReview?: boolean; correctionStatus?: string }[]) {
  // A day nobody checked out of is still undecided, whatever was stored at 11:59 PM.
  const records = all.map((r) => (needsReview(r) ? { dayStatus: null } : r));
  return {
    present:          records.filter(r => r.dayStatus === 'present').length,
    halfDay:          records.filter(r => r.dayStatus === 'half_day').length,
    shortHoursAbsent: records.filter(r => r.dayStatus === 'absent').length,
    pending:          records.filter(r => !r.dayStatus).length,
  };
}

export type AttendanceDayStatus = 'present' | 'half_day' | 'absent' | 'weekly_off' | 'holiday' | 'leave' | 'pending' | 'upcoming' | 'needs_review';

export interface AttendanceDayEntry {
  date: string;
  weekday: number;
  status: AttendanceDayStatus;
  checkIn: Date | null;
  checkOut: Date | null;
  hoursWorked: number | null;
  hoursWorkedLabel: string | null;
  isLate: boolean;
  attendanceStatus: string | null; // 'present' | 'wfh' from the raw record, if any
  holidayName?: string | null;     // set when status === 'holiday'
  halfDayLeave?: boolean;          // half of the day is approved leave
}


export function buildAttendanceDayBreakdown(params: {
  from: Date;
  to: Date;
  workDays: number[];
  leaveDateKeys: Set<string>;
  records: Array<{
    date: Date; checkIn: Date; checkOut?: Date | null; hoursWorked?: number | null;
    dayStatus?: string | null; isLate: boolean; status?: string | null;
  }>;
  settings: AttendanceThresholds;
  todayIST: Date;
  /** Workspace holidays by "YYYY-MM-DD". A holiday is never absent/scheduled — see below. */
  holidays?: Map<string, { name: string }>;
  /** Dates with an approved HALF-day leave: half of the day is still expected. */
  halfLeaveDateKeys?: Set<string>;
  /** Required hours for dates where a half-day WFH lowers them. */
  requiredByDate?: Map<string, number>;
}) {
  const { from, to, workDays, leaveDateKeys, settings, todayIST, holidays, halfLeaveDateKeys, requiredByDate } = params;
  const byDate = new Map(params.records.map((r) => [istDateKey(r.date), r]));

  const days: AttendanceDayEntry[] = [];
  let daysPresent = 0, daysHalfDay = 0, daysAbsent = 0, scheduledDays = 0, requiredHours = 0;

  for (let t = from.getTime(); t <= to.getTime(); t += 86_400_000) {
    const day = new Date(t);
    const key = istDateKey(day);
    const weekday = istWeekday(day);
    const rec = byDate.get(key);
    const blank = { date: key, weekday, checkIn: null, checkOut: null, hoursWorked: null, hoursWorkedLabel: null, isLate: false, attendanceStatus: null };

    // A holiday is a paid day off: not scheduled, never absent, and it wins over
    // weekly-off/leave so the calendar names it. If someone worked anyway, keep
    // their punch details visible (their hours still count toward totals).
    const holiday = holidays?.get(key);
    if (holiday) {
      days.push({
        ...blank, status: 'holiday', holidayName: holiday.name,
        ...(rec ? { checkIn: rec.checkIn, checkOut: rec.checkOut ?? null, hoursWorked: rec.hoursWorked ?? null, attendanceStatus: rec.status ?? null } : {}),
      });
      continue;
    }

    if (!workDays.includes(weekday)) { days.push({ ...blank, status: 'weekly_off' }); continue; }
    if (leaveDateKeys.has(key))      { days.push({ ...blank, status: 'leave' });      continue; }
    if (t > todayIST.getTime())      { days.push({ ...blank, status: 'upcoming' });   continue; }

    const halfLeave = halfLeaveDateKeys?.has(key) ?? false;
    const extra = halfLeave ? { halfDayLeave: true } : {};
    const share = halfLeave ? 0.5 : 1; // how much of a day is still expected
    const hoursOwed = halfLeave ? settings.minimumHalfDayHours : requiredByDate?.get(key);
    const owe = () => {
      scheduledDays += share;
      requiredHours += halfLeave ? settings.dailyRequiredHours / 2 : requiredByDate?.get(key) ?? settings.dailyRequiredHours;
    };
    const punched = rec && { checkIn: rec.checkIn, hoursWorked: rec.hoursWorked ?? null, isLate: rec.isLate, attendanceStatus: rec.status ?? null };

    // Today isn't over: not absent and not owed until the day is finished.
    if (t === todayIST.getTime() && !rec?.checkOut) {
      days.push({ ...blank, ...extra, ...punched, status: rec ? 'pending' : 'upcoming' });
      continue;
    }

    if (!rec) { owe(); daysAbsent += share; days.push({ ...blank, ...extra, status: 'absent' }); continue; }

    // Closed by the system at 11:59 PM: not counted either way until someone confirms the times.
    if (needsReview(rec)) {
      days.push({ ...blank, ...extra, ...punched, checkOut: rec.checkOut ?? null, hoursWorked: rec.hoursWorked ?? null, hoursWorkedLabel: formatHoursLabel(rec.hoursWorked ?? 0), status: 'needs_review' });
      continue;
    }

    owe();
    if (!rec.checkOut) {
      days.push({ ...blank, ...extra, ...punched, status: 'pending' });
      continue;
    }

    // Always derive from hours: a stored dayStatus can be stale after a correction.
    const status: AttendanceDayStatus = halfLeave
      ? ((rec.hoursWorked ?? 0) >= (hoursOwed as number) ? 'present' : 'absent')
      : dayStatusFor(rec.hoursWorked, settings, hoursOwed);
    if (status === 'present') daysPresent += share;
    else if (status === 'half_day') daysHalfDay += share;
    else daysAbsent += share;

    days.push({
      ...extra, date: key, weekday, status,
      checkIn: rec.checkIn, checkOut: rec.checkOut ?? null,
      hoursWorked: rec.hoursWorked ?? null,
      hoursWorkedLabel: formatHoursLabel(rec.hoursWorked ?? 0),
      isLate: rec.isLate, attendanceStatus: rec.status ?? null,
    });
  }

  return { days, summary: { scheduledDays, daysPresent, daysHalfDay, daysAbsent }, requiredHours: Math.round(requiredHours * 100) / 100 };
}

const confirmedHours = (r: any): number => (needsReview(r) ? 0 : r.hoursWorked ?? 0);

/** Splits approved leave into whole-day dates and half-day dates. */
function leaveKeys(leaves: Array<{ startDate: Date; endDate: Date; isHalfDay?: boolean }>) {
  return {
    leaveDateKeys: expandLeaveDateKeys(leaves.filter((l) => !l.isHalfDay)),
    halfLeaveDateKeys: expandLeaveDateKeys(leaves.filter((l) => l.isHalfDay)),
  };
}

/** Every calendar date (IST) an approved leave request covers, as istDateKey strings. */
function expandLeaveDateKeys(leaves: Array<{ startDate: Date; endDate: Date }>): Set<string> {
  const keys = new Set<string>();
  for (const lv of leaves) {
    for (let t = startOfISTDay(lv.startDate).getTime(); t <= startOfISTDay(lv.endDate).getTime(); t += 86_400_000) {
      keys.add(istDateKey(new Date(t)));
    }
  }
  return keys;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Convert "HH:MM" to total minutes since midnight */
function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Calculate hours worked, rounded to 2 decimal places */
function calcHours(checkIn: Date, checkOut: Date): number {
  return Math.round(((checkOut.getTime() - checkIn.getTime()) / 3_600_000) * 100) / 100;
}

// ─── Team-member: Check in ────────────────────────────────────────────────────
export async function checkIn(req: Request, res: Response): Promise<void> {
  try {
    const memberId    = (req as any).userId;
    const workspaceId = (req as any).workspaceId;
    const now         = new Date();
    const today       = startOfISTDay(now);

    const existing = await Attendance.findOne({ teamMemberId: memberId, date: today });
    if (existing) {
      res.status(409).json({ message: 'Already checked in today' });
      return;
    }

    const shift = await resolveShift(memberId, workspaceId);
    const shiftStartMin = timeToMinutes(shift.startTime) + (shift.gracePeriodMinutes ?? 0);

    const nowMin = istMinutesSinceMidnight(now);
    const isLate = nowMin > shiftStartMin;

    // If an approved WFH request covers today, tag this check-in as 'wfh' instead of 'present'
    const approvedWFH = await WFHRequest.findOne({
      requestedBy: memberId,
      status: 'approved',
      startDate: { $lte: today },
      endDate:   { $gte: today },
    });
    // Geo-fencing: refuses the punch (with a reason) or says which mode it is. A no-op while both toggles are off.
    const punch = await checkPunch(req, res, { action: 'checkin', now });
    if (!punch) return;
    const status = punch.mode ? (punch.mode === 'wfh' ? 'wfh' : 'present') : (approvedWFH ? 'wfh' : 'present');

    const record = await Attendance.create({
      teamMemberId:  memberId,
      workspaceId,
      date:          today,
      checkIn:       now,
      isLate,
      isAutoCheckout: false,
      shiftSnapshot: { name: shift.name, startTime: shift.startTime, endTime: shift.endTime },
      status,
      ...punch.fields,
    });

    await punch.done();
    // Their task clock picks up where the day starts.
    await resumeAutoTimerForMember(workspaceId, memberId);

    res.status(201).json({ message: 'Checked in', attendance: record });
  } catch (err: any) {
    // Two check-ins at once: the unique index keeps one.
    if (err?.code === 11000) { res.status(409).json({ message: 'Already checked in today', code: 'DUPLICATE_CHECK_IN' }); return; }
    res.status(500).json({ message: err.message });
  }
}

// ─── Team-member: Check out ───────────────────────────────────────────────────
export async function checkOut(req: Request, res: Response): Promise<void> {
  try {
    const memberId = (req as any).userId;
    const now      = new Date();
    const today    = startOfISTDay(now);

    const record = await Attendance.findOne({ teamMemberId: memberId, date: today });
    if (!record)          { res.status(404).json({ message: 'No check-in found for today', code: 'CHECK_IN_REQUIRED' }); return; }
    if (record.checkOut)  { res.status(409).json({ message: 'Already checked out today' }); return; }

    // Check-out is validated on its own: a good check-in does not carry over.
    const punch = await checkPunch(req, res, { action: 'checkout', now, record });
    if (!punch) return;
    Object.assign(record, punch.fields);

    record.checkOut    = now;
    record.hoursWorked = calcHours(record.checkIn, now);

    // Classify the day (present/half_day/absent) against this workspace's
    // attendanceSettings — applies identically whether status is 'present' or
    // 'wfh'; WFH is not exempted from hours-based classification.
    const owner = await User.findById(record.workspaceId).select('attendanceSettings');
    const settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
    // A single half-day WFH only owes half a day's hours (see services/wfhDay.ts).
    const { requiredHours } = await requiredHoursOnDay(record.teamMemberId, today, settings);
    record.dayStatus = dayStatusFor(record.hoursWorked, settings, requiredHours);

    // Only save while still checked in, so two simultaneous check-outs can't both win.
    (record as any).$where = { checkOut: null };
    await record.save();
    await punch.done();
    await stopAutoTimersForMember(memberId, now, 'checkout');

    // Tell the member straight away how much of the day is still owed. The Earned Leave deduction
    // itself is applied by the nightly job (so a correction request can still change it) — this
    // is the same number that job will use.
    const shortfall = computeDayShortfall(record.hoursWorked, settings.minimumPresentHours, requiredHours);

    res.json({ message: 'Checked out', attendance: withHoursLabel(record), shortfall });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Team-member: Today's record ──────────────────────────────────────────────
export async function getToday(req: Request, res: Response): Promise<void> {
  try {
    const memberId = (req as any).userId;
    const today    = startOfISTDay(new Date());
    const record   = await Attendance.findOne({ teamMemberId: memberId, date: today });
    res.json({ attendance: record ? withHoursLabel(record) : null });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Team-member: My attendance history ───────────────────────────────────────
// GET /api/attendance/my?month=2026-06   (defaults to current month)
export async function getMyHistory(req: Request, res: Response): Promise<void> {
  try {
    const memberId = (req as any).userId;
    const { month } = req.query as { month?: string };

    const ref = month ? new Date(`${month}-01`) : new Date();
const { from, to } = istMonthRange(month);

    const records = await Attendance.find({
      teamMemberId: memberId,
      date: { $gte: from, $lte: to },
    }).sort({ date: -1 });

    const present = records.filter(r => !r.isLate).length;
    const late    = records.filter(r => r.isLate).length;
    const totalHours = records.reduce((sum, r) => sum + confirmedHours(r), 0);
    const roundedTotalHours = Math.round(totalHours * 100) / 100;

    res.json({
      month: month ?? `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, '0')}`,
      summary: {
        totalDays: records.length,
        present,
        late,
        totalHours: roundedTotalHours,
        totalHoursLabel: formatHoursLabel(roundedTotalHours),
        dayStatusCounts: dayStatusCounts(records),
      },
      records: records.map(withHoursLabel),
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}


// ─── Admin: Team attendance for a date ────────────────────────────────────────
// GET /api/attendance/team?date=2026-06-24   (defaults to today)
export async function getTeamAttendance(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { date: dateStr } = req.query as { date?: string };

    const ref = dateStr ? new Date(dateStr) : new Date();
    const day = startOfISTDay(ref);
    const weekday = istWeekday(day); // 0=Sun … 6=Sat, in IST

    // All active members + owner's user doc + attendance records + workspace default shift (in parallel)
    const [allMembers, owner, records, defaultShift] = await Promise.all([
      TeamMember.find({ invitedBy: workspaceId, status: 'active' })
        .select('name email role shiftId')
        .populate('role', 'name')
        .populate('shiftId'),
      User.findById(workspaceId).select('name email'),
      Attendance.find({ workspaceId, date: day }).populate({
        path: 'teamMemberId',
        select: 'name email role shiftId',
        populate: { path: 'role', select: 'name' },
      }),
      resolveCanonicalDefaultShift(workspaceId),
    ]);

    // A member's scheduled work days: their own assigned shift, else the workspace
    // default shift, else Mon–Fri — mirrors the fallback chain in resolveShift().
    const DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5];
    const defaultWorkDays = defaultShift?.workDays ?? DEFAULT_WORK_DAYS;
    const workDaysFor = (member: any): number[] => (member?.shiftId as any)?.workDays ?? defaultWorkDays;

    // A member's currently-effective shift (own assigned shift, else workspace default,
    // else the built-in fallback) — for display on roster rows that have no attendance
    // record yet (absent / day-off), where there's no shiftSnapshot to fall back on.
    const shiftInfoFor = (member: any) => {
      const assigned = member?.shiftId as any;
      if (assigned) return { name: assigned.name, startTime: assigned.startTime, endTime: assigned.endTime };
      if (defaultShift) return { name: defaultShift.name, startTime: defaultShift.startTime, endTime: defaultShift.endTime };
      return { name: DEFAULT_SHIFT.name, startTime: DEFAULT_SHIFT.startTime, endTime: DEFAULT_SHIFT.endTime };
    };
    const withShift = (member: any) => {
      const obj: any = typeof member.toObject === 'function' ? member.toObject() : member;
      return { ...obj, shift: shiftInfoFor(member) };
    };

    // The owner's own attendance record has teamMemberId === workspaceId, which is a
    // User._id, not a TeamMember._id — so populate('teamMemberId', ...TeamMember) finds
    // nothing and leaves it null. Patch that record back in manually with owner info.
   const ownerRecord = records.find(r => r.teamMemberId == null);
if (ownerRecord && owner) {
  (ownerRecord as any).teamMemberId = { _id: owner._id, name: owner.name, email: owner.email, role: 'owner' };
}


    const checkedInIds = new Set(
      records
        .filter(r => r.teamMemberId != null)
        .map(r => String((r.teamMemberId as any)._id))
    );

    // Only flag a member "absent" if today is actually one of their scheduled work
    // days (per their shift's workDays). Otherwise they're off duty, not absent.
    // On a workspace holiday nobody is absent: everyone who didn't check in is simply off.
    const holiday = await getHolidayOn(workspaceId, day);
    const notCheckedIn   = allMembers.filter(m => !checkedInIds.has(String(m._id)));
    const leaves: any[] = await LeaveRequest.find({ workspaceId, status: 'approved', startDate: { $lte: day }, endDate: { $gte: day } });
    const onFullLeave = new Set(leaves.filter(l => !l.isHalfDay).map(l => String(l.requestedBy)));
    const onHalfLeave = new Set(leaves.filter(l => l.isHalfDay).map(l => String(l.requestedBy)));
    const expected       = holiday ? [] : notCheckedIn.filter(m => workDaysFor(m).includes(weekday));
    const onLeaveMembers = expected.filter(m => onFullLeave.has(String(m._id))).map(withShift);
    const absentMembers  = expected.filter(m => !onFullLeave.has(String(m._id)))
      .map(m => ({ ...withShift(m), halfDayLeave: onHalfLeave.has(String(m._id)) }));
    const offDutyMembers = holiday ? notCheckedIn.map(withShift) : notCheckedIn.filter(m => !workDaysFor(m).includes(weekday)).map(withShift);

    // Owner's record first, then the rest in their existing order
    const sortedRecords = [...records].sort((a: any, b: any) => {
      const aIsOwner = String(a.teamMemberId?._id) === String(workspaceId);
      const bIsOwner = String(b.teamMemberId?._id) === String(workspaceId);
      if (aIsOwner && !bIsOwner) return -1;
      if (!aIsOwner && bIsOwner) return 1;
      return 0;
    });

    const present    = records.length;
    const late       = records.filter(r => r.isLate).length;
    const checkedOut = records.filter(r => r.checkOut).length;
    const absent     = absentMembers.length;
    // Owner always resolves to the workspace default shift (mirrors resolveShift()'s fallback).
    const ownerScheduledToday = !holiday && defaultWorkDays.includes(weekday);
    const scheduled  = holiday ? 0 : allMembers.filter(m => workDaysFor(m).includes(weekday)).length + (ownerScheduledToday ? 1 : 0) - onLeaveMembers.length;

    res.json({
      date: istDateKey(day),
      holiday: holiday ? { name: holiday.name } : null, // set when the day is a workspace holiday
      summary: {
        total:      allMembers.length + 1, // +1 for the owner
        scheduled,                          // how many were actually expected to work this day
        present,
        late,
        checkedOut,
        stillIn:    present - checkedOut,
        absent,     // no check-in at all on a scheduled day
        dayOff:     offDutyMembers.length,
        onLeave:    onLeaveMembers.length,
        dayStatusCounts: dayStatusCounts(records), // hours-aware present/half_day/short-hours-absent among those who DID check in
      },
      records: sortedRecords.map(withHoursLabel),
      absentMembers,
      onLeaveMembers,
      offDutyMembers,
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}


// ─── Admin: Team attendance totals for a date range ───────────────────────────
// GET /api/attendance/team-range?from=2026-06-01&to=2026-06-15
export async function getTeamAttendanceRange(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { from: fromStr, to: toStr } = req.query as { from?: string; to?: string };

    if (!fromStr || !toStr) {
      res.status(400).json({ message: '"from" and "to" query params are required (YYYY-MM-DD)' });
      return;
    }

    const rawFrom = new Date(fromStr);
    const rawTo   = new Date(toStr);

    if (isNaN(rawFrom.getTime()) || isNaN(rawTo.getTime())) {
      res.status(400).json({ message: 'Invalid date format, expected YYYY-MM-DD' });
      return;
    }

    const from = startOfISTDay(rawFrom);
    const to   = startOfISTDay(rawTo);

    if (to < from) {
      res.status(400).json({ message: '"to" date must be on or after "from" date' });
      return;
    }

    const [allMembers, owner, records, defaultShift, approvedLeaves, holidays] = await Promise.all([
      TeamMember.find({ invitedBy: workspaceId, status: 'active' })
        .select('name email role createdAt shiftId')
        .populate('role', 'name')
        .populate('shiftId'),
      User.findById(workspaceId).select('name email createdAt attendanceSettings'),
      Attendance.find({ workspaceId, date: { $gte: from, $lte: to } }),
      resolveCanonicalDefaultShift(workspaceId),
      // Every member's approved leave overlapping the range, in one query —
      // grouped per member below instead of querying per member in a loop.
      LeaveRequest.find({
        workspaceId,
        status: 'approved',
        startDate: { $lte: to },
        endDate: { $gte: from },
      }),
      getHolidayMap(workspaceId, from, to),
    ]);

    // Same fallback chain as getTeamAttendance/resolveShift: a member's own
    // assigned shift's workDays, else the workspace default shift's, else Mon–Fri.
    const DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5];
    const defaultWorkDays = defaultShift?.workDays ?? DEFAULT_WORK_DAYS;
    const workDaysFor = (member: any): number[] => (member?.shiftId as any)?.workDays ?? defaultWorkDays;
    const settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
    const todayIST = startOfISTDay(new Date());
    const wfhHours = await halfDayWfhHours(allMembers.map((m: any) => m._id), from, to, settings);

    // Group full records + approved-leave date keys per member, so each
    // member's day-by-day breakdown only sees their own data.
    const recordsByMember = new Map<string, typeof records>();
    for (const r of records) {
      const key = String(r.teamMemberId ?? workspaceId);
      const arr = recordsByMember.get(key) ?? [];
      arr.push(r);
      recordsByMember.set(key, arr);
    }
    const leavesByMember = new Map<string, typeof approvedLeaves>();
    for (const lv of approvedLeaves) {
      const key = String(lv.requestedBy);
      const arr = leavesByMember.get(key) ?? [];
      arr.push(lv);
      leavesByMember.set(key, arr);
    }

    const roster = [
      ...(owner
        ? [{ _id: owner._id, name: owner.name, email: owner.email, role: 'owner', joinDate: (owner as any).createdAt, shiftId: null }]
        : []),
      ...allMembers.map((m: any) => ({
        _id: m._id, name: m.name, email: m.email, role: m.role?.name ?? '—', joinDate: m.createdAt, shiftId: m.shiftId,
      })),
    ];

    const rangeDays = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;

    const summary = roster.map((m) => {
      const memberId = String(m._id);
      const memberRecords = recordsByMember.get(memberId) ?? [];

      // Effective start = later of (range start) or (member's join day, IST-normalized).
      // This prevents penalizing members who joined mid-range with false "absent" days
      // for dates before they were part of the workspace.
      const joinDay = m.joinDate ? startOfISTDay(new Date(m.joinDate)) : from;
      const effectiveFrom = joinDay > from ? joinDay : from;

      const requiredByDate = new Map([...wfhHours].filter(([k]) => k.startsWith(`${memberId}|`)).map(([k, v]) => [k.split('|')[1], v]));
      const { days, summary: dayCounts, requiredHours } = effectiveFrom > to
        ? { days: [] as AttendanceDayEntry[], summary: { scheduledDays: 0, daysPresent: 0, daysHalfDay: 0, daysAbsent: 0 }, requiredHours: 0 }
        : buildAttendanceDayBreakdown({
            from: effectiveFrom, to,
            workDays: workDaysFor(m),
            ...leaveKeys((leavesByMember.get(memberId) ?? []) as any[]),
            requiredByDate,
            records: memberRecords as any[],
            settings,
            todayIST,
            holidays,
          });

      const late       = memberRecords.filter(r => r.isLate).length;
      const autoOut     = memberRecords.filter(r => r.isAutoCheckout).length;
      const totalHours  = memberRecords.reduce((sum, r) => sum + confirmedHours(r), 0);
      const countedRecords = memberRecords.filter((r) => !needsReview(r)).length;
      const totalHoursRounded = Math.round(totalHours * 100) / 100;

      const hoursShortfall = Math.max(Math.round((requiredHours - totalHoursRounded) * 100) / 100, 0);

      return {
        memberId: m._id,
        name: m.name,
        email: m.email,
        role: m.role,
        eligibleDays: dayCounts.scheduledDays,
        daysPresent: dayCounts.daysPresent,
        daysHalfDay: dayCounts.daysHalfDay,
        daysAbsent: dayCounts.daysAbsent,
        daysLate: late,
        autoCheckouts: autoOut,
        totalHours: totalHoursRounded,
        avgHoursPerDay: countedRecords ? Math.round((totalHours / countedRecords) * 100) / 100 : 0,
        requiredHours,
        hoursShortfall,
        metRequiredHours: hoursShortfall === 0,
        days, // full day-by-day breakdown, for an expandable per-member view
      };
    });

    res.json({ from: istDateKey(from), to: istDateKey(to), rangeDays, summary });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Team-member: My attendance totals for a date range ──────────────────────
// GET /api/attendance/my-range?from=2026-06-01&to=2026-06-15
export async function getMyAttendanceRange(req: Request, res: Response): Promise<void> {
  try {
    const memberId = (req as any).userId;
    const { from: fromStr, to: toStr } = req.query as { from?: string; to?: string };

    if (!fromStr || !toStr) {
      res.status(400).json({ message: '"from" and "to" query params are required (YYYY-MM-DD)' });
      return;
    }

    const rawFrom = new Date(fromStr);
    const rawTo   = new Date(toStr);
    if (isNaN(rawFrom.getTime()) || isNaN(rawTo.getTime())) {
      res.status(400).json({ message: 'Invalid date format, expected YYYY-MM-DD' });
      return;
    }

    const from = startOfISTDay(rawFrom);
    const to   = startOfISTDay(rawTo);
    if (to < from) {
      res.status(400).json({ message: '"to" date must be on or after "from" date' });
      return;
    }

    const [member, records] = await Promise.all([
      TeamMember.findById(memberId).select('invitedBy shiftId').populate('shiftId'),
      Attendance.find({ teamMemberId: memberId, date: { $gte: from, $lte: to } }),
    ]);
    const workspaceId = (member as any)?.invitedBy;

    const [defaultShift, owner, approvedLeaves, holidays] = await Promise.all([
      workspaceId ? resolveCanonicalDefaultShift(workspaceId) : null,
      workspaceId ? User.findById(workspaceId).select('attendanceSettings') : null,
      LeaveRequest.find({
        requestedBy: memberId,
        status: 'approved',
        startDate: { $lte: to },
        endDate: { $gte: from },
      }),
      workspaceId ? getHolidayMap(workspaceId, from, to) : new Map<string, { name: string }>(),
    ]);

    const settings = owner?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;
    const DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5];
    // Same fallback chain used everywhere else: own shift's workDays, else the
    // workspace default shift's, else Mon–Fri.
    const workDays = (member?.shiftId as any)?.workDays ?? defaultShift?.workDays ?? DEFAULT_WORK_DAYS;

    const { days, summary: dayCounts } = buildAttendanceDayBreakdown({
      from, to, workDays,
      ...leaveKeys(approvedLeaves as any[]),
      requiredByDate: new Map([...await halfDayWfhHours([memberId], from, to, settings)].map(([k, v]) => [k.split('|')[1], v])),
      records: records as any[],
      settings,
      todayIST: startOfISTDay(new Date()),
      holidays,
    });

    const present    = records.filter(r => !needsReview(r)).length; // days with confirmed punches — for hours averaging only
    const late       = records.filter(r => r.isLate).length;
    const autoOut    = records.filter(r => r.isAutoCheckout).length;
    const totalHours = records.reduce((sum, r) => sum + confirmedHours(r), 0);
    const rangeDays  = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;

    res.json({
      from: istDateKey(from),
      to:   istDateKey(to),
      rangeDays,
      summary: {
        ...dayCounts,
        daysLate:      late,
        autoCheckouts: autoOut,
        totalHours:    Math.round(totalHours * 100) / 100,
        avgHoursPerDay: present ? Math.round((totalHours / present) * 100) / 100 : 0,
      },
      days,
      records,
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}


// ─── Admin: Specific member history ───────────────────────────────────────────
// GET /api/attendance/member/:memberId?month=2026-06
export async function getMemberHistory(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { memberId } = req.params;
    const { month } = req.query as { month?: string };

const ref = month ? new Date(`${month}-01`) : new Date();
const { from, to } = istMonthRange(month);

    const records = await Attendance.find({
      teamMemberId: memberId,
      workspaceId,
      date: { $gte: from, $lte: to },
    }).sort({ date: -1 });

    const present    = records.filter(r => !r.isLate).length;
    const late       = records.filter(r => r.isLate).length;
    const autoOut    = records.filter(r => r.isAutoCheckout).length;
    const totalHours = records.reduce((sum, r) => sum + confirmedHours(r), 0);
    const roundedTotalHours = Math.round(totalHours * 100) / 100;

    res.json({
      memberId,
      month: month ?? `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, '0')}`,
      summary: {
        totalDays: records.length,
        present,
        late,
        autoOut,
        totalHours: roundedTotalHours,
        totalHoursLabel: formatHoursLabel(roundedTotalHours),
        dayStatusCounts: dayStatusCounts(records),
      },
      records: records.map(withHoursLabel),
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Admin: Dashboard summary stats ───────────────────────────────────────────
// GET /api/attendance/summary?month=2026-06
export async function getSummary(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { month } = req.query as { month?: string };

   const ref = month ? new Date(`${month}-01`) : new Date();
const { from, to } = istMonthRange(month);

    // Today's snapshot
    const today   = startOfISTDay(new Date());
    const todayRecs = await Attendance.find({ workspaceId, date: today });

    // Monthly aggregation
    const monthRecs = await Attendance.find({
      workspaceId,
      date: { $gte: from, $lte: to },
    });

    res.json({
      today: {
        present:    todayRecs.length,
        late:       todayRecs.filter(r => r.isLate).length,
        checkedOut: todayRecs.filter(r => r.checkOut).length,
        stillIn:    todayRecs.filter(r => !r.checkOut).length,
        dayStatusCounts: dayStatusCounts(todayRecs),
      },
      month: {
        label:      month ?? `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, '0')}`,
        totalPunches: monthRecs.length,
        latePunches:  monthRecs.filter(r => r.isLate).length,
        autoCheckouts: monthRecs.filter(r => r.isAutoCheckout).length,
        dayStatusCounts: dayStatusCounts(monthRecs),
      },
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}