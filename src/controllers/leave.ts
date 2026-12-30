import { Request, Response } from "express";
import mongoose from "mongoose";
import LeaveType from "../models/LeaveType";
import LeaveBalance from "../models/LeaveBalance";
import LeaveRequest from "../models/LeaveRequest";
import TeamMember from "../models/TeamMember";
import Attendance from "../models/Attendance";
import User from "../models/User";
import EarnedLeaveDeduction from "../models/EarnedLeaveDeduction";
import LeaveAdjustment from "../models/LeaveAdjustment";
import { startOfISTDay, endOfISTDay, todayISTDate, istWeekday, istYearMonth, istDateKey, istMonthRange } from "../utils/istDate";
import { createActivityNotification } from "../services/notificationService";
import { getWeeklyOffDaysForMemberIds } from "../services/weeklyOff";
import { countWorkingDays, workingDateKeys } from "../utils/workingDays";
import { getFlexiHoliday, getHolidayMap, getHolidayOn } from "../services/holidayService";
import { ensureBalancesForMember, ensureBalancesForType } from "../services/leaveBalanceService";
import { grants } from '../utils/permissionKey';
import { adjustUsed, reverseDeductions } from "../services/autoDeductions";
import { netLeaveDays, returnLeaveForWorkedDay } from "../services/workedLeave";
import { isLeaveAdmin, leaveApproverIds } from "../services/leaveApprovers";
import { creditMonthlyLeave, markCreditedUpTo } from "../services/leaveAccrualService";
import { CREDIT_MODES, creditModeOf } from "../utils/leaveCredit";
import { stopAutoTimersForMember } from "../services/autoTimer";

export const EARNED_LEAVE_NAME = "Earned Leave";
// Default yearly quota for a brand-new workspace's Earned Leave type.
// Admin can change this any time via PUT /api/leaves/types/:id — it only
// controls how much accrues per month (daysPerYear / 12).
const EARNED_LEAVE_DEFAULT_DAYS_PER_YEAR = 12;

// ─── Date Helpers ─────────────────────────────────────────────────────────────
// IST bucketing lives in ../utils/istDate.ts — shared with attendance.ts and
// the cron jobs so "today"/"this day" always means the same instant everywhere.

// Working-day counting lives in utils/workingDays.ts (weekly offs AND holidays
// are skipped). Re-exported here because the WFH and payroll modules import it
// from this file.
export { countWorkingDays };

// ─── Shared Helpers (exported for use in team controller) ────────────────────

/**
 * Called after a new LeaveType is created.
 * Creates LeaveBalance records for every active member in the workspace.
 *
 * System-default types (Earned Leave) start every member at `allocated: 0` —
 * their balance is built up by the monthly accrual job instead of being
 * granted in full up front.
 */
export async function createBalancesForNewType(
  workspaceId: string,
  leaveTypeId: string,
  daysPerYear: number,
  year: number,
  isSystemDefault = false,
): Promise<void> {
  // Delegates to the shared, idempotent service. It covers active AND pending
  // members (pending ones used to be skipped, so they never got this type),
  // and reads daysPerYear / isSystemDefault from the saved type itself.
  void daysPerYear;
  void isSystemDefault;
  await ensureBalancesForType(workspaceId, leaveTypeId, year);
  await creditNow({ workspaceId, typeId: leaveTypeId });
}

/**
 * Called after a new TeamMember is invited/activated.
 * Creates LeaveBalance records for every active leave type in the workspace.
 *
 * System-default types (Earned Leave) start at `allocated: 0` and pick up
 * monthly accruals going forward, same as everyone else.
 */
export async function createBalancesForNewMember(
  workspaceId: string,
  teamMemberId: string,
  year: number,
): Promise<void> {
  // Delegates to the shared, idempotent service (only creates what is missing,
  // and logs real errors instead of swallowing them).
  await ensureBalancesForMember(workspaceId, teamMemberId, year);
  await creditNow({ workspaceId, memberId: teamMemberId });
}

/** This month's share straight away for a new member or type. The nightly job retries if it fails. */
async function creditNow(only: { workspaceId: string; memberId?: string; typeId?: string }): Promise<void> {
  try {
    await creditMonthlyLeave(only);
  } catch (err) {
    console.error("[leave/creditNow]", err);
  }
}

/**
 * Ensures a workspace has its system-default "Earned Leave" type.
 * Called on account registration for new workspaces, and once at server
 * startup to backfill any workspace created before this feature existed.
 */
export async function ensureEarnedLeaveType(
  workspaceId: string,
): Promise<void> {
  const existing = await LeaveType.findOne({
    workspaceId,
    isSystemDefault: true,
  });
  if (existing) return;

  const leaveType = await LeaveType.create({
    workspaceId,
    name: EARNED_LEAVE_NAME,
    description:
      "System default leave. Accrues automatically every month and is used to auto-deduct unapproved absences and short working hours.",
    daysPerYear: EARNED_LEAVE_DEFAULT_DAYS_PER_YEAR,
    allowRollover: true,
    creditMode: "monthly",
    color: "#10b981",
    isActive: true,
    createdBy: workspaceId,
    isSystemDefault: true,
  });

  const year = new Date().getFullYear();
  await createBalancesForNewType(
    workspaceId,
    String(leaveType._id),
    leaveType.daysPerYear,
    year,
    true,
  );
}

/**
 * One-time startup backfill: makes sure every existing workspace (User) has
 * an Earned Leave type, for workspaces created before this feature shipped.
 */
export async function backfillEarnedLeaveTypes(): Promise<void> {
  const owners = await User.find({}).select("_id");
  for (const owner of owners) {
    await ensureEarnedLeaveType(String(owner._id));
  }
}

// ─── Admin: Create Leave Type ─────────────────────────────────────────────────
// POST /api/leaves/types
export async function createLeaveType(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const actorId = (req as any).userId;
    const { name, description, daysPerYear, allowRollover, color, creditMode } = req.body;

    if (creditMode != null && !CREDIT_MODES.includes(creditMode)) {
      res.status(400).json({ message: "creditMode must be monthly, yearly or flexi" });
      return;
    }
    if (!name || daysPerYear == null) {
      res.status(400).json({ message: "name and daysPerYear are required" });
      return;
    }

    const leaveType = await LeaveType.create({
      workspaceId,
      name,
      description,
      daysPerYear,
      allowRollover: allowRollover ?? false,
      color: color ?? "#6366f1",
      creditMode: creditModeOf({ name, creditMode }),
      isActive: true,
      createdBy: actorId,
    });

    // Auto-create balance records for all active members
    const year = new Date().getFullYear();
    await createBalancesForNewType(
      workspaceId,
      String(leaveType._id),
      daysPerYear,
      year,
    );

    res.status(201).json({ message: "Leave type created", leaveType });
  } catch (err: any) {
    if (err.code === 11000) {
      res
        .status(409)
        .json({ message: "A leave type with this name already exists" });
      return;
    }
    console.error("[leave/createType]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── List Leave Types ──────────────────────────────────────────────────────────
// GET /api/leaves/types
// Owner (or an Admin-accessLevel member) → all types with isActive info, no balance
// Other members → active types + remaining balance for current year
export async function getLeaveTypes(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;
    const memberId = (req as any).userId;

    let isAdminView = accountType === "owner";
    if (!isAdminView && accountType === "member") {
      const member = await TeamMember.findById(memberId)
        .select("role")
        .populate("role", "accessLevel");
      isAdminView = (member?.role as any)?.accessLevel === "Admin";
    }

    if (isAdminView) {
      const types = await LeaveType.find({ workspaceId }).sort({
        createdAt: 1,
      });
      res.json({ leaveTypes: types });
      return;
    }

    // Member: active types + personal balance
    const year = new Date().getFullYear();
    const types = await LeaveType.find({ workspaceId, isActive: true }).sort({
      createdAt: 1,
    });

    const balances = await LeaveBalance.find({
      teamMemberId: memberId,
      leaveTypeId: { $in: types.map((t) => t._id) },
      year,
    });

    const balanceMap = new Map(balances.map((b) => [String(b.leaveTypeId), b]));

    const result = types.map((t) => {
      const bal = balanceMap.get(String(t._id));
      return {
        _id: t._id,
        name: t.name,
        description: t.description,
        color: t.color,
        daysPerYear: t.daysPerYear,
        allowRollover: t.allowRollover,
        creditMode: creditModeOf(t),
        balance: bal
          ? {
              allocated: bal.allocated,
              carriedOver: bal.carriedOver,
              used: bal.used,
              remaining: Math.max(
                0,
                bal.allocated + bal.carriedOver - bal.used,
              ),
            }
          : { allocated: 0, carriedOver: 0, used: 0, remaining: 0 },
      };
    });

    res.json({ leaveTypes: result });
  } catch (err: any) {
    console.error("[leave/getTypes]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Admin: Update Leave Type ─────────────────────────────────────────────────
// PUT /api/leaves/types/:id

export async function updateLeaveType(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const ownerId = (req as any).workspaceId;
    const { name, description, daysPerYear, allowRollover, color, isActive, creditMode } = req.body;

    if (creditMode != null && !CREDIT_MODES.includes(creditMode)) {
      res.status(400).json({ message: "creditMode must be monthly, yearly or flexi" });
      return;
    }

    const leaveType = await LeaveType.findOne({
      _id: req.params.id,
      workspaceId: ownerId,
    });
    if (!leaveType) {
      res.status(404).json({ message: "Leave type not found" });
      return;
    }

    if (leaveType.isSystemDefault && name != null && name !== leaveType.name) {
      res
        .status(400)
        .json({
          message: `"${leaveType.name}" is a system default leave type and cannot be renamed`,
        });
      return;
    }

    if (leaveType.isSystemDefault && isActive === false) {
      res
        .status(400)
        .json({
          message: `"${leaveType.name}" is a system default leave type and cannot be deactivated`,
        });
      return;
    }

    if (name != null) leaveType.name = name;
    if (description != null) leaveType.description = description;
    if (allowRollover != null) leaveType.allowRollover = allowRollover;
    if (color != null) leaveType.color = color;
    if (isActive != null) leaveType.isActive = isActive;

    const oldMode = creditModeOf(leaveType);
    const newMode = leaveType.isSystemDefault ? "monthly" : (creditMode ?? oldMode);
    const daysChanged = daysPerYear != null && daysPerYear !== leaveType.daysPerYear;
    if (daysChanged) leaveType.daysPerYear = daysPerYear;
    leaveType.creditMode = newMode;

    const { year, month } = istYearMonth(new Date());
    if (newMode === "monthly") {
      // What people already have stays; the new number applies to the months still to come.
      if (oldMode !== "monthly") await markCreditedUpTo(leaveType._id, year, month);
    } else if (daysChanged || oldMode === "monthly") {
      await LeaveBalance.updateMany(
        { leaveTypeId: leaveType._id, year },
        { $set: { allocated: leaveType.daysPerYear } },
      );
    }

    await leaveType.save();
    res.json({ message: "Leave type updated", leaveType });
  } catch (err: any) {
    if (err.code === 11000) {
      res
        .status(409)
        .json({ message: "A leave type with this name already exists" });
      return;
    }
    console.error("[leave/updateType]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Admin: Deactivate Leave Type ─────────────────────────────────────────────
// DELETE /api/leaves/types/:id
export async function deleteLeaveType(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const ownerId = (req as any).workspaceId;

    const existing = await LeaveType.findOne({
      _id: req.params.id,
      workspaceId: ownerId,
    });
    if (!existing) {
      res.status(404).json({ message: "Leave type not found" });
      return;
    }
    if (existing.isSystemDefault) {
      res
        .status(400)
        .json({
          message: `"${existing.name}" is a system default leave type and cannot be deactivated`,
        });
      return;
    }

    const leaveType = await LeaveType.findOneAndUpdate(
      { _id: req.params.id, workspaceId: ownerId },
      { $set: { isActive: false } },
      { returnDocument: 'after' },
    );
    res.json({ message: "Leave type deactivated", leaveType });
  } catch (err: any) {
    console.error("[leave/deleteType]", err);
    res.status(500).json({ message: "Server error" });
  }
}
// ─── Admin: Deactivate Leave Type ─────────────────────────────────────────────
// DELETE /api/leaves/types/:id


// ─── Admin: All Leave Requests ────────────────────────────────────────────────
// GET /api/leaves/requests?status=pending&memberId=xxx&month=2026-06
export async function getAllRequests(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { status, memberId, month } = req.query as Record<
      string,
      string | undefined
    >;

    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(
      100,
      Math.max(1, parseInt(req.query.limit as string, 10) || 10),
    );

    const filter: Record<string, any> = { workspaceId };
    if (status) filter.status = status;
    if (memberId) filter.requestedBy = memberId;

    if (month) {
      const { from, to } = istMonthRange(month);
      filter.startDate = { $lte: to };
      filter.endDate = { $gte: from };
    }

    const total = await LeaveRequest.countDocuments(filter);

    const requests = await LeaveRequest.find(filter)
      .populate({
        path: "requestedBy",
        select: "name email role",
        populate: { path: "role", select: "name" },
      })
      .populate("leaveTypeId", "name color")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    res.json({ total, page, limit, requests });
  } catch (err: any) {
    console.error("[leave/getAllRequests]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Admin: Daily Leave Overview ──────────────────────────────────────────────
// GET /api/leaves/overview?date=2026-06-24   (defaults to today)
export async function getLeaveOverview(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { date: dateStr } = req.query as { date?: string };

    const targetDate = dateStr ? startOfISTDay(new Date(dateStr)) : todayISTDate();

    // All active members in workspace
    const members = await TeamMember.find({
      invitedBy: workspaceId,
      status: "active",
    })
      .select("name email role")
      .populate("role", "name");

    // Approved leaves covering this date
    const approvedLeaves = await LeaveRequest.find({
      workspaceId,
      status: "approved",
      startDate: { $lte: targetDate },
      endDate: { $gte: targetDate },
    })
      .populate({
        path: "requestedBy",
        select: "name email role",
        populate: { path: "role", select: "name" },
      })
      .populate("leaveTypeId", "name color");

    // Attendance check-ins for this date
    const attendanceRecords = await Attendance.find({
      workspaceId,
      date: targetDate,
    }).select("teamMemberId isLate checkIn checkOut status");

    const onLeaveIds = new Set(
      approvedLeaves.map((l) => String(l.requestedBy)),
    );
    const checkedInMap = new Map(
      attendanceRecords.map((a) => [String(a.teamMemberId), a]),
    );

    // On a workspace holiday nobody who didn't check in is absent — they're off.
    const holiday = await getHolidayOn(workspaceId, targetDate);

    const onLeave: any[] = [];
    const present: any[] = [];
    const absent: any[] = [];
    const dayOff: any[] = [];

    for (const member of members) {
      const id = String(member._id);
      if (onLeaveIds.has(id)) {
        const leaveReq = approvedLeaves.find(
          (l) => String(l.requestedBy) === id,
        );
        onLeave.push({ member, leaveRequest: leaveReq });
      } else if (checkedInMap.has(id)) {
        const att = checkedInMap.get(id)!;
        present.push({
          member,
          checkIn: att.checkIn,
          checkOut: att.checkOut ?? null,
          isLate: att.isLate,
          status: att.status,
        });
      } else if (holiday) {
        dayOff.push({ member });
      } else {
        absent.push({ member });
      }
    }

    res.json({
      date: istDateKey(targetDate),
      holiday: holiday ? { name: holiday.name } : null,
      summary: {
        total: members.length,
        onLeave: onLeave.length,
        present: present.length,
        absent: absent.length,
        dayOff: dayOff.length,
      },
      onLeave,
      present,
      absent,
      dayOff,
    });
  } catch (err: any) {
    console.error("[leave/overview]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Period filter helpers (week / month / custom range) ─────────────────────
// Balance endpoints accept an optional ?from=YYYY-MM-DD&to=YYYY-MM-DD (IST
// calendar days, inclusive). When present, they also report how many days were
// USED inside that window, per leave type.

class PeriodError extends Error {}

interface Period {
  from: string;       // YYYY-MM-DD
  to: string;         // YYYY-MM-DD
  fromStart: Date;    // IST midnight of `from`
  toStart: Date;      // IST midnight of `to`
  toEnd: Date;        // 23:59:59.999 IST of `to`
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PERIOD_DAYS = 400;

/** null when no period was requested; throws PeriodError when it is invalid. */
function parsePeriod(from: unknown, to: unknown): Period | null {
  if (!from && !to) return null;
  if (typeof from !== "string" || typeof to !== "string" || !DATE_KEY_RE.test(from) || !DATE_KEY_RE.test(to)) {
    throw new PeriodError("from and to must both be dates in YYYY-MM-DD format");
  }
  const fromStart = startOfISTDay(new Date(`${from}T12:00:00+05:30`));
  const toStart = startOfISTDay(new Date(`${to}T12:00:00+05:30`));
  if (Number.isNaN(fromStart.getTime()) || Number.isNaN(toStart.getTime())) {
    throw new PeriodError("Invalid date");
  }
  if (fromStart > toStart) throw new PeriodError("'from' must be on or before 'to'");
  const spanDays = Math.round((toStart.getTime() - fromStart.getTime()) / 86_400_000) + 1;
  if (spanDays > MAX_PERIOD_DAYS) {
    throw new PeriodError(`Date range too long (max ${MAX_PERIOD_DAYS} days)`);
  }
  return { from, to, fromStart, toStart, toEnd: endOfISTDay(toStart) };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Days actually USED inside `period`:
 *   • approved leave requests, counting only the days that fall inside the window
 *     (a leave that runs Sep 30 – Oct 2 contributes only its October days to an
 *     October filter; weekly-offs are skipped the same way as when applying)
 *   • Earned Leave auto-deductions dated inside the window
 * Pass `memberId` for a single person, omit for the whole workspace.
 */
async function computeUsageInPeriod(workspaceId: string, period: Period, memberId?: string) {
  const holidays = await getHolidayMap(workspaceId, period.fromStart, period.toStart);

  const requestFilter: Record<string, any> = {
    workspaceId,
    status: "approved",
    startDate: { $lte: period.toStart },
    endDate: { $gte: period.fromStart },
  };
  const deductionFilter: Record<string, any> = {
    workspaceId,
    date: { $gte: period.fromStart, $lte: period.toEnd },
  };
  if (memberId) {
    requestFilter.requestedBy = memberId;
    deductionFilter.teamMemberId = memberId;
  }

  const [requests, deductions] = await Promise.all([
    LeaveRequest.find(requestFilter).select("requestedBy leaveTypeId isLWP isHalfDay startDate endDate workedDays"),
    EarnedLeaveDeduction.find({ ...deductionFilter, reversedAt: null }).select("teamMemberId leaveTypeId amount"),
  ]);

  // Each person's leave is counted by THEIR shift's days off (the workspace default if they have none).
  const { defaultOff, byMember: offByMember } = await getWeeklyOffDaysForMemberIds(
    String(workspaceId), requests.map((r) => r.requestedBy),
  );

  const leave = new Map<string, number>(); // `${member}|${type}` → days taken as leave
  const auto = new Map<string, number>();  // `${member}|${type}` → days auto-deducted
  const lwp = new Map<string, number>();   // member → Leave Without Pay days

  for (const r of requests) {
    const days = r.isHalfDay
      ? 0.5
      : countWorkingDays(
          r.startDate > period.fromStart ? r.startDate : period.fromStart,
          r.endDate < period.toStart ? r.endDate : period.toStart,
          offByMember.get(String(r.requestedBy)) ?? defaultOff,
          holidays,
        );
    // Days they worked despite the leave don't count.
    const worked = (r.workedDays ?? [])
      .filter((w) => w.date >= istDateKey(period.fromStart) && w.date <= istDateKey(period.toStart))
      .reduce((n, w) => n + w.days, 0);
    const counted = days - worked;
    if (counted <= 0) continue;
    const member = String(r.requestedBy);
    if (r.isLWP || !r.leaveTypeId) {
      lwp.set(member, (lwp.get(member) ?? 0) + counted);
    } else {
      const key = `${member}|${r.leaveTypeId}`;
      leave.set(key, (leave.get(key) ?? 0) + counted);
    }
  }

  for (const d of deductions) {
    const key = `${d.teamMemberId}|${d.leaveTypeId}`;
    auto.set(key, (auto.get(key) ?? 0) + d.amount);
  }

  return { leave, auto, lwp };
}

// ─── Admin: Everyone's Leave Balances ─────────────────────────────────────────
// GET /api/leaves/balances?year=2026
// One row per active team member, one entry per leave type: how much was
// allocated, how much has been USED (approved leave + auto-deductions),
// how much is waiting for approval, and how much is LEFT. Leave Without Pay
// has no balance, so it is reported separately as day counts.
export async function getAllBalances(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    const currentYear = istYearMonth(new Date()).year;
    const parsedYear = parseInt(req.query.year as string, 10);
    const year =
      Number.isInteger(parsedYear) && parsedYear >= 2000 && parsedYear <= 2100
        ? parsedYear
        : currentYear;

    // Calendar-year window in IST (same bucketing the rest of the module uses)
    const yearStart = new Date(`${year}-01-01T00:00:00+05:30`);
    const yearEnd = new Date(`${year + 1}-01-01T00:00:00+05:30`);

    // Optional week / month / custom window → "used in period" figures
    const period = parsePeriod(req.query.from, req.query.to);
    const usage = period ? await computeUsageInPeriod(String(workspaceId), period) : null;

    const [members, allTypes, balances, yearRequests] = await Promise.all([
      TeamMember.find({ invitedBy: workspaceId, status: "active" })
        .select("name email role")
        .populate("role", "name")
        .sort({ name: 1 }),
      LeaveType.find({ workspaceId }).sort({ createdAt: 1 }),
      LeaveBalance.find({ workspaceId, year }),
      LeaveRequest.find({
        workspaceId,
        status: { $in: ["pending", "approved"] },
        startDate: { $gte: yearStart, $lt: yearEnd },
      }).select("requestedBy leaveTypeId isLWP status totalDays workedDays"),
    ]);

    // Only balances of the members being listed (ignore removed/inactive people)
    const memberIdSet = new Set(members.map((m) => String(m._id)));

    // Show every active type, plus deactivated ones that still carry usage
    // for one of the listed members
    const typeIdsWithUsage = new Set(
      balances
        .filter((b) => b.used > 0 && memberIdSet.has(String(b.teamMemberId)))
        .map((b) => String(b.leaveTypeId)),
    );
    const types = allTypes.filter(
      (t) => t.isActive || typeIdsWithUsage.has(String(t._id)),
    );

    const balanceMap = new Map(
      balances.map((b) => [`${b.teamMemberId}|${b.leaveTypeId}`, b]),
    );

    // Pending days per member+type, and LWP days per member
    const pendingMap = new Map<string, number>();
    const lwpUsedMap = new Map<string, number>();
    const lwpPendingMap = new Map<string, number>();
    for (const r of yearRequests) {
      const memberKey = String(r.requestedBy);
      if (r.isLWP || !r.leaveTypeId) {
        const target = r.status === "approved" ? lwpUsedMap : lwpPendingMap;
        target.set(memberKey, (target.get(memberKey) ?? 0) + netLeaveDays(r));
      } else if (r.status === "pending") {
        const key = `${memberKey}|${r.leaveTypeId}`;
        pendingMap.set(key, (pendingMap.get(key) ?? 0) + r.totalDays);
      }
    }

    let grandUsed = 0;
    let grandPending = 0;
    let grandUsedInPeriod = 0;

    const rows = members.map((member) => {
      const memberKey = String(member._id);
      let totalAllocated = 0;
      let totalUsed = 0;
      let totalRemaining = 0;
      let totalPending = 0;
      let totalUsedInPeriod = 0;

      const perType = types.map((t) => {
        const key = `${memberKey}|${t._id}`;
        const bal = balanceMap.get(key);
        const allocated = bal?.allocated ?? 0;
        const carriedOver = bal?.carriedOver ?? 0;
        const used = bal?.used ?? 0;
        const pending = pendingMap.get(key) ?? 0;
        const remaining = Math.max(0, allocated + carriedOver - used);

        // "Used" counts every type (days already taken are taken). Allocated /
        // left / pending only count active types — a deactivated type's old
        // allowance is no longer available to the member.
        totalUsed += used;
        if (t.isActive) {
          totalAllocated += allocated + carriedOver;
          totalRemaining += remaining;
          totalPending += pending;
        }

        const autoInPeriod = round2(usage?.auto.get(key) ?? 0);
        const usedInPeriod = round2((usage?.leave.get(key) ?? 0) + autoInPeriod);
        totalUsedInPeriod += usedInPeriod;

        return {
          leaveTypeId: t._id,
          allocated,
          carriedOver,
          used,
          pending,
          remaining,
          ...(period ? { usedInPeriod, autoInPeriod } : {}),
        };
      });

      const lwpPending = lwpPendingMap.get(memberKey) ?? 0;
      const lwpInPeriod = round2(usage?.lwp.get(memberKey) ?? 0);
      grandUsed += totalUsed;
      grandPending += totalPending + lwpPending;
      grandUsedInPeriod += totalUsedInPeriod;

      return {
        member,
        balances: perType,
        lwp: {
          used: lwpUsedMap.get(memberKey) ?? 0,
          pending: lwpPending,
          ...(period ? { usedInPeriod: lwpInPeriod } : {}),
        },
        totals: {
          allocated: totalAllocated,
          used: totalUsed,
          remaining: totalRemaining,
          pending: totalPending,
          ...(period ? { usedInPeriod: round2(totalUsedInPeriod) } : {}),
        },
      };
    });

    res.json({
      year,
      period: period ? { from: period.from, to: period.to } : null,
      leaveTypes: types.map((t) => ({
        _id: t._id,
        name: t.name,
        color: t.color,
        isActive: t.isActive,
      })),
      summary: {
        members: members.length,
        totalDaysUsed: grandUsed,
        totalDaysPending: grandPending,
        ...(period ? { totalDaysUsedInPeriod: round2(grandUsedInPeriod) } : {}),
      },
      members: rows,
    });
  } catch (err: any) {
    if (err instanceof PeriodError) {
      res.status(400).json({ message: err.message });
      return;
    }
    console.error("[leave/getAllBalances]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Admin: One member's full leave history ───────────────────────────────────
// GET /api/leaves/member/:memberId?from=YYYY-MM-DD&to=YYYY-MM-DD   (or ?year=2026)
// Every leave request of one person inside the window — which type, which exact
// working days, status, who is/was the approver and when they decided — plus
// the automatic Earned Leave deductions in the same window.

export async function getMemberLeaveDetail(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { memberId } = req.params;

    if (!mongoose.isValidObjectId(memberId)) {
      res.status(400).json({ message: "Invalid member id" });
      return;
    }

    const member = await TeamMember.findOne({ _id: memberId, invitedBy: workspaceId })
      .select("name email role status")
      .populate("role", "name");
    if (!member) {
      res.status(404).json({ message: "Team member not found" });
      return;
    }

    // Window = ?from&to when given, otherwise the whole calendar year
    const currentYear = istYearMonth(new Date()).year;
    const parsedYear = parseInt(req.query.year as string, 10);
    const year =
      Number.isInteger(parsedYear) && parsedYear >= 2000 && parsedYear <= 2100
        ? parsedYear
        : currentYear;
    const win = parsePeriod(req.query.from, req.query.to) ?? parsePeriod(`${year}-01-01`, `${year}-12-31`)!;

    const [weeklyOffDays, holidays, requests, deductions] = await Promise.all([
      // this person's own days off (their shift), not the workspace's
      getWeeklyOffDaysForMemberIds(String(workspaceId), [member._id]).then(({ byMember, defaultOff }) => byMember.get(String(member._id)) ?? defaultOff),
      getHolidayMap(workspaceId, win.fromStart, win.toStart),
      LeaveRequest.find({
        workspaceId,
        requestedBy: member._id,
        startDate: { $lte: win.toStart },
        endDate: { $gte: win.fromStart },
      })
        .populate("leaveTypeId", "name color")
        .populate("reviewerId", "name email")
        .sort({ startDate: -1 })
        .lean(),
      EarnedLeaveDeduction.find({
        workspaceId,
        teamMemberId: member._id,
        date: { $gte: win.fromStart, $lte: win.toEnd },
        reversedAt: null,
      })
        .populate("leaveTypeId", "name color")
        .sort({ date: -1 })
        .lean(),
    ]);

    const items = requests.map((r: any) => {
      const from = r.startDate > win.fromStart ? r.startDate : win.fromStart;
      const to = r.endDate < win.toStart ? r.endDate : win.toStart;
      const dates = r.isHalfDay ? [istDateKey(r.startDate)] : workingDateKeys(from, to, weeklyOffDays, holidays);
      const worked = (r.workedDays ?? []).filter((w: any) => dates.includes(w.date)).reduce((n: number, w: any) => n + w.days, 0);
      return { ...r, dates, daysInWindow: (r.isHalfDay ? 0.5 : dates.length) - worked };
    });

    const summary = {
      requests: items.length,
      approved: items.filter((r) => r.status === "approved").length,
      pending: items.filter((r) => r.status === "pending").length,
      rejected: items.filter((r) => r.status === "rejected").length,
      cancelled: items.filter((r) => r.status === "cancelled").length,
      approvedDays: round2(items.filter((r) => r.status === "approved" && !r.isLWP && r.leaveTypeId).reduce((n, r) => n + r.daysInWindow, 0)),
      lwpDays: round2(items.filter((r) => r.status === "approved" && (r.isLWP || !r.leaveTypeId)).reduce((n, r) => n + r.daysInWindow, 0)),
      pendingDays: round2(items.filter((r) => r.status === "pending").reduce((n, r) => n + r.daysInWindow, 0)),
      autoDeductedDays: round2(deductions.reduce((n, d: any) => n + d.amount, 0)),
    };

    res.json({
      member,
      period: { from: win.from, to: win.to },
      summary,
      requests: items,
      autoDeductions: deductions,
    });
  } catch (err: any) {
    if (err instanceof PeriodError) {
      res.status(400).json({ message: err.message });
      return;
    }
    console.error("[leave/getMemberLeaveDetail]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Member: My Leave Balance ─────────────────────────────────────────────────
// GET /api/leaves/balance
export async function getMyBalance(req: Request, res: Response): Promise<void> {
  try {
    const memberId = (req as any).userId;
    const workspaceId = (req as any).workspaceId;
    const year = new Date().getFullYear();

    const yearStart = new Date(`${year}-01-01T00:00:00+05:30`);
    const yearEnd = new Date(`${year + 1}-01-01T00:00:00+05:30`);

    const period = parsePeriod(req.query.from, req.query.to);
    const usage = period ? await computeUsageInPeriod(String(workspaceId), period, String(memberId)) : null;

    const [balances, myRequests] = await Promise.all([
      LeaveBalance.find({ teamMemberId: memberId, year }).populate(
        "leaveTypeId",
        "name color daysPerYear allowRollover",
      ),
      LeaveRequest.find({
        requestedBy: memberId,
        status: { $in: ["pending", "approved"] },
        startDate: { $gte: yearStart, $lt: yearEnd },
      }).select("leaveTypeId isLWP status totalDays workedDays"),
    ]);

    // Days still waiting for approval, per leave type — plus LWP counts
    const pendingByType = new Map<string, number>();
    let lwpUsed = 0;
    let lwpPending = 0;
    for (const r of myRequests) {
      if (r.isLWP || !r.leaveTypeId) {
        if (r.status === "approved") lwpUsed += netLeaveDays(r);
        else lwpPending += r.totalDays;
      } else if (r.status === "pending") {
        const key = String(r.leaveTypeId);
        pendingByType.set(key, (pendingByType.get(key) ?? 0) + r.totalDays);
      }
    }

    let totalUsedInPeriod = 0;
    const result = balances.map((b) => {
      const typeId = String((b.leaveTypeId as any)?._id ?? b.leaveTypeId);
      const key = `${memberId}|${typeId}`;
      const autoInPeriod = round2(usage?.auto.get(key) ?? 0);
      const usedInPeriod = round2((usage?.leave.get(key) ?? 0) + autoInPeriod);
      totalUsedInPeriod += usedInPeriod;
      return {
        leaveType: b.leaveTypeId,
        allocated: b.allocated,
        carriedOver: b.carriedOver,
        used: b.used,
        pending: pendingByType.get(typeId) ?? 0,
        remaining: Math.max(0, b.allocated + b.carriedOver - b.used),
        ...(period ? { usedInPeriod, autoInPeriod } : {}),
      };
    });

    const lwpInPeriod = round2(usage?.lwp.get(String(memberId)) ?? 0);

    res.json({
      year,
      workspaceId,
      period: period ? { from: period.from, to: period.to } : null,
      balances: result,
      lwp: {
        used: lwpUsed,
        pending: lwpPending,
        ...(period ? { usedInPeriod: lwpInPeriod } : {}),
      },
      ...(period ? { totalUsedInPeriod: round2(totalUsedInPeriod + lwpInPeriod) } : {}),
    });
  } catch (err: any) {
    if (err instanceof PeriodError) {
      res.status(400).json({ message: err.message });
      return;
    }
    console.error("[leave/getMyBalance]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Member: Submit Leave Request ─────────────────────────────────────────────
// POST /api/leaves/request
export async function submitLeaveRequest(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const memberId = (req as any).userId;
    const workspaceId = (req as any).workspaceId;

    const {
      leaveTypeId,
      isLWP,
      startDate: startStr,
      endDate: endStr,
      isHalfDay,
      halfDayPeriod,
      reason,
    } = req.body;

    if (!startStr || !endStr || !reason) {
      res
        .status(400)
        .json({ message: "startDate, endDate and reason are required" });
      return;
    }
    if (!isLWP && !leaveTypeId) {
      res
        .status(400)
        .json({ message: "leaveTypeId is required unless isLWP is true" });
      return;
    }

    const startDate = startOfISTDay(new Date(startStr));
    const endDate = startOfISTDay(new Date(endStr));
    const today = todayISTDate();

    if (startDate < today) {
      res
        .status(400)
        .json({ message: "Leave cannot be requested for past dates" });
      return;
    }
    if (endDate < startDate) {
      res
        .status(400)
        .json({ message: "endDate must be on or after startDate" });
      return;
    }

    // Workspace's configured thresholds — replaces the old hardcoded 4h/Sun+Sat.
    const workspaceOwner = await User.findById(workspaceId).select('attendanceSettings');
    const MIN_AFTERNOON_HALF_DAY_HOURS =
      workspaceOwner?.attendanceSettings?.minimumHalfDayHours ?? 4;
    // Days are counted by the applicant's OWN shift (its days off), or the workspace default if they have none:
    // someone on a Mon–Sat shift is working on Saturday, so a Saturday of leave is a day of leave.
    const { byMember: offByMember, defaultOff } = await getWeeklyOffDaysForMemberIds(String(workspaceId), [memberId]);
    const weeklyOffDays = offByMember.get(String(memberId)) ?? defaultOff;
    // Holidays in the requested range — they are not working days, so they are
    // never deducted from the leave balance.
    const holidays = await getHolidayMap(workspaceId, startDate, endDate);

    if (isHalfDay) {
      const holidayOnDay = holidays.get(istDateKey(startDate));
      if (holidayOnDay) {
        res.status(400).json({
          message: `${istDateKey(startDate)} is a holiday (${holidayOnDay.name}) — no leave is needed for it.`,
        });
        return;
      }
      if (startDate.getTime() !== endDate.getTime()) {
        res
          .status(400)
          .json({
            message:
              "Half-day leave must be on a single day (startDate === endDate)",
          });
        return;
      }
      if (!halfDayPeriod || !["morning", "afternoon"].includes(halfDayPeriod)) {
        res
          .status(400)
          .json({
            message:
              'halfDayPeriod must be "morning" or "afternoon" for half-day leaves',
          });
        return;
      }

      // Eligibility check ONLY applies to afternoon half-day requests for TODAY —
      // an afternoon half-day means "I worked the morning, let me skip the afternoon",
      // so we verify enough of the morning was actually worked.
      // Morning half-day has no such requirement — the person is opting out of the
      // morning session regardless of whether they've checked in yet or already came in.
      if (
        halfDayPeriod === "afternoon" &&
        startDate.getTime() === today.getTime()
      ) {
        const attendance = await Attendance.findOne({
          teamMemberId: memberId,
          date: today,
        });

        if (!attendance || !attendance.checkIn) {
          res.status(400).json({
            message:
              "You must be checked in today before applying for an afternoon half-day leave.",
          });
          return;
        }

        const checkInTime = new Date(attendance.checkIn);
        const hoursWorked = (Date.now() - checkInTime.getTime()) / 3_600_000;

        if (hoursWorked < MIN_AFTERNOON_HALF_DAY_HOURS) {
          const remainingMinutesTotal = Math.ceil(
            (MIN_AFTERNOON_HALF_DAY_HOURS - hoursWorked) * 60,
          );
          const remH = Math.floor(remainingMinutesTotal / 60);
          const remM = remainingMinutesTotal % 60;
          const remainingLabel = remH > 0 ? `${remH}h ${remM}m` : `${remM}m`;

          const eligibleAt = new Date(
            checkInTime.getTime() + MIN_AFTERNOON_HALF_DAY_HOURS * 3_600_000,
          );
          const eligibleAtStr = eligibleAt.toLocaleTimeString("en-IN", {
            hour: "numeric",
            minute: "2-digit",
            timeZone: "Asia/Kolkata",
          });

          res.status(400).json({
            message: `You need to work at least ${MIN_AFTERNOON_HALF_DAY_HOURS} hours before applying for an afternoon half-day. You've worked ${hoursWorked.toFixed(1)}h so far — try again in ${remainingLabel} (around ${eligibleAtStr}).`,
          });
          return;
        }
      }
    }

    const totalDays = isHalfDay ? 0.5 : countWorkingDays(startDate, endDate, weeklyOffDays, holidays);
    if (totalDays === 0) {
      res
        .status(400)
        .json({
          message: holidays.size > 0
            ? "Selected date range has no working days — it only covers weekly offs and holidays"
            : "Selected date range has no working days",
        });
      return;
    }

    const leaveType = isLWP ? null : await LeaveType.findOne({ _id: leaveTypeId, workspaceId });
    if (!isLWP && !leaveType) {
      res.status(400).json({ message: "Leave type not found" });
      return;
    }
    const isFlexi = Boolean(leaveType) && creditModeOf(leaveType!) === "flexi";
    if (isFlexi) {
      if (isHalfDay || startDate.getTime() !== endDate.getTime()) {
        res.status(400).json({ message: "A flexi leave is one full day — pick a single flexi holiday." });
        return;
      }
      if (!(await getFlexiHoliday(workspaceId, startDate))) {
        res.status(400).json({ message: `${istDateKey(startDate)} is not a flexi holiday. Pick one from the list.` });
        return;
      }
    }

    const overlap = await LeaveRequest.findOne({
      requestedBy: memberId,
      status: { $in: ["pending", "approved"] },
      startDate: { $lte: endDate },
      endDate: { $gte: startDate },
    });
    if (overlap) {
      res
        .status(409)
        .json({
          message: "You already have a leave request covering those dates",
        });
      return;
    }

    const member = await TeamMember.findById(memberId);
    if (!member?.reportingManager) {
      res.status(400).json({
        message:
          "You do not have a reporting manager assigned. Contact your admin.",
      });
      return;
    }

    if (!isLWP) {
      const year = istYearMonth(startDate).year;
      const balance = await LeaveBalance.findOne({
        teamMemberId: memberId,
        leaveTypeId,
        year,
      });
      if (!balance) {
        res
          .status(400)
          .json({ message: "No leave balance found for this leave type" });
        return;
      }
      // Flexi picks still waiting for approval count too, so nobody books more days than their quota.
      const waiting = isFlexi
        ? await LeaveRequest.countDocuments({ requestedBy: memberId, leaveTypeId, status: "pending" })
        : 0;
      const remaining = balance.allocated + balance.carriedOver - balance.used - waiting;
      if (remaining < totalDays) {
        res.status(400).json({
          message: `Insufficient balance. Available: ${remaining} day(s). Consider applying for Leave Without Pay.`,
        });
        return;
      }
    }

    const leaveRequest = await LeaveRequest.create({
      workspaceId,
      requestedBy: memberId,
      leaveTypeId: isLWP ? null : leaveTypeId,
      isLWP: Boolean(isLWP),
      startDate,
      endDate,
      isHalfDay: Boolean(isHalfDay),
      halfDayPeriod: isHalfDay ? halfDayPeriod : null,
      totalDays,
      reason,
      status: "pending",
      reviewerId: member.reportingManager,
      reviewerModel: member.reportingManagerModel,
    });

    const populated = await leaveRequest.populate([
      { path: "leaveTypeId", select: "name color" },
      { path: "requestedBy", select: "name email" },
      { path: "reviewerId", select: "name email" },
    ]);

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String(memberId),
      baseRecipientIds: await leaveApproverIds(String(workspaceId), member.reportingManager, String(memberId)),
      module: "leaveRequest",
      entityId: String(leaveRequest._id),
      event: "submitted",
      title: "Leave request awaiting your approval",
      message: `A leave request for ${totalDays} day(s) needs your review`,
      link: `/dashboard/leave?openId=${leaveRequest._id}`,
    });

    res
      .status(201)
      .json({ message: "Leave request submitted", leaveRequest: populated });
  } catch (err: any) {
    console.error("[leave/submit]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Member: My Leave Requests ────────────────────────────────────────────────
// GET /api/leaves/my?status=pending
export async function getMyRequests(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const memberId = (req as any).userId;
    const { status } = req.query as { status?: string };

    const filter: Record<string, any> = { requestedBy: memberId };
    if (status) filter.status = status;

    const requests = await LeaveRequest.find(filter)
      .populate("leaveTypeId", "name color")
      .populate("reviewerId", "name email")
      .sort({ createdAt: -1 });

    res.json({ total: requests.length, requests });
  } catch (err: any) {
    console.error("[leave/myRequests]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Member: Cancel Leave Request ─────────────────────────────────────────────
// DELETE /api/leaves/request/:id
export async function cancelLeaveRequest(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const memberId = (req as any).userId;

    const leaveRequest = await LeaveRequest.findOne({
      _id: req.params.id,
      requestedBy: memberId,
    });

    if (!leaveRequest) {
      res.status(404).json({ message: "Leave request not found" });
      return;
    }
    if (leaveRequest.status !== "pending") {
      res
        .status(400)
        .json({ message: "Only pending requests can be cancelled" });
      return;
    }

    // Only if it is still pending: an approval may have landed a moment ago.
    const cancelled = await LeaveRequest.findOneAndUpdate(
      { _id: leaveRequest._id, status: "pending" },
      { $set: { status: "cancelled" } },
      { returnDocument: "after" },
    );
    if (!cancelled) {
      res.status(400).json({ message: "Only pending requests can be cancelled" });
      return;
    }

    // Populate so the member's list keeps the type name/colour and approver
    // after the row is swapped for the updated request.
    const populated = await cancelled.populate([
      { path: "leaveTypeId", select: "name color" },
      { path: "reviewerId", select: "name email" },
    ]);

    res.json({ message: "Leave request cancelled", leaveRequest: populated });
  } catch (err: any) {
    console.error("[leave/cancel]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Manager: Pending Requests Queue ──────────────────────────────────────────
// GET /api/leaves/pending

export async function getPendingRequests(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const userId = (req as any).userId;
    const workspaceId = (req as any).workspaceId;
    const accountType = (req as any).accountType;

    let filter: Record<string, any>;

    if (accountType === "owner") {
      filter = { workspaceId: userId, status: "pending" };
    } else {
      // A member sees only requests assigned to them as reviewer — unless they
      // hold team:read permission, in which case they see the full workspace
      // queue too (same visibility an owner has).
      const member = await TeamMember.findById(userId).select("permissions");
      const hasTeamAccess = grants(member?.permissions, "team", "read");

      filter = hasTeamAccess || (await isLeaveAdmin(userId))
        ? { workspaceId, status: "pending" }
        : { reviewerId: userId, reviewerModel: "TeamMember", status: "pending" };
    }

    const requests = await LeaveRequest.find(filter)
      .populate({
        path: "requestedBy",
        select: "name email role",
        populate: { path: "role", select: "name" },
      })
      .populate("leaveTypeId", "name color")
      .sort({ createdAt: 1 });

    res.json({ total: requests.length, requests });
  } catch (err: any) {
    console.error("[leave/pending]", err);
    res.status(500).json({ message: "Server error" });
  }
}
/** The request, if this user may decide it: the owner, an Admin (never their own) or the assigned reviewer. */
async function findDecidableRequest(req: Request) {
  const { userId, accountType, workspaceId } = req as any;
  const _id = req.params.id;
  if (accountType === "owner") return LeaveRequest.findOne({ _id, workspaceId: userId });
  if (await isLeaveAdmin(userId)) {
    return LeaveRequest.findOne({ _id, workspaceId, requestedBy: { $ne: userId } });
  }
  return LeaveRequest.findOne({ _id, reviewerId: userId, reviewerModel: "TeamMember" });
}

// ─── Manager: Approve Leave Request ───────────────────────────────────────────
// PATCH /api/leaves/:id/approve

export async function approveLeaveRequest(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const userId = (req as any).userId;
    const accountType = (req as any).accountType;
    const { reviewNote } = req.body;

    const found = await findDecidableRequest(req);

    if (!found) {
      res.status(404).json({ message: "Leave request not found or not assigned to you" });
      return;
    }
    if (found.status !== "pending") {
      res.status(400).json({ message: `Request is already ${found.status}` });
      return;
    }

    const paid = !found.isLWP && Boolean(found.leaveTypeId);
    const year = istYearMonth(found.startDate).year;
    const coveredDays = {
      teamMemberId: found.requestedBy,
      date: { $gte: found.startDate, $lte: found.endDate },
    };

    if (paid) {
      const balance = await LeaveBalance.findOne({
        teamMemberId: found.requestedBy,
        leaveTypeId: found.leaveTypeId,
        year,
      });

      if (!balance) {
        res.status(400).json({ message: "No leave balance found for this member and leave type" });
        return;
      }

      // Days already auto-deducted for these dates come back on approval, so they count as available.
      const deducted = await EarnedLeaveDeduction.find({ ...coveredDays, reversedAt: null });
      const comingBack = deducted
        .filter((d) => String(d.leaveTypeId) === String(found.leaveTypeId) && istYearMonth(d.date).year === year)
        .reduce((n, d) => n + d.amount, 0);
      const remaining = balance.allocated + balance.carriedOver - balance.used + comingBack;
      if (remaining < found.totalDays) {
        res.status(400).json({
          message: `Member has insufficient balance (${remaining} day(s) remaining).`,
        });
        return;
      }
    }

    // Claim the request before touching any balance, so it can't be approved (and charged) twice.
    // Records who actually decided: the owner or an Admin may act instead of the assigned manager.
    const leaveRequest = await LeaveRequest.findOneAndUpdate(
      { _id: found._id, status: "pending" },
      {
        $set: {
          status: "approved",
          reviewerId: userId,
          reviewerModel: accountType === "owner" ? "User" : "TeamMember",
          reviewNote: reviewNote ?? null,
          reviewedAt: new Date(),
        },
      },
      { returnDocument: "after" },
    );
    if (!leaveRequest) {
      res.status(400).json({ message: "Request has already been processed" });
      return;
    }

    let returnedDays = 0;
    try {
      // If these dates were marked absent while the request waited, give that back first.
      returnedDays = await reverseDeductions(coveredDays, "leave_approved");
      if (paid) await adjustUsed(leaveRequest.requestedBy, leaveRequest.leaveTypeId, year, leaveRequest.totalDays);
    } catch (balanceErr) {
      await LeaveRequest.updateOne({ _id: leaveRequest._id }, { $set: { status: "pending" } });
      throw balanceErr;
    }

    // Capture the raw id BEFORE populate() mutates requestedBy in place.
    const requestedById = leaveRequest.requestedBy.toString();

    // Approved after the fact for days they actually worked: return those straight away.
    try {
      for (let t = leaveRequest.startDate.getTime(); t <= leaveRequest.endDate.getTime() && t < todayISTDate().getTime(); t += 86_400_000) {
        await returnLeaveForWorkedDay(String(leaveRequest.workspaceId), requestedById, new Date(t));
      }
    } catch (workedErr) {
      console.error("[leave/approve] could not check worked days (approval itself succeeded):", workedErr);
    }

    const populated = await leaveRequest.populate([
      { path: "requestedBy", select: "name email role", populate: { path: "role", select: "name" } },
      { path: "leaveTypeId", select: "name color" },
      { path: "reviewerId", select: "name email" },
    ]);

    // Full-day leave that covers today stops the person's task clock.
    try {
      const todayKey = istDateKey(new Date());
      if (!leaveRequest.isHalfDay && istDateKey(leaveRequest.startDate) <= todayKey && istDateKey(leaveRequest.endDate) >= todayKey) {
        await stopAutoTimersForMember(requestedById, new Date(), "leave");
      }
    } catch (timerErr) {
      console.error("[leave/approve] could not stop the task clock (approval itself succeeded):", timerErr);
    }

    // Respond now — the approval (and balance deduction) already succeeded
    // and is durable. Nothing after this should be able to surface as a
    // client-facing failure for an action that already went through.
    res.json({ message: "Leave request approved", leaveRequest: populated, returnedDays });

    try {
      await createActivityNotification({
        workspaceId: String(leaveRequest.workspaceId),
        actorId: String(userId),
        baseRecipientIds: [requestedById],
        module: "leaveRequest",
        entityId: String(leaveRequest._id),
        event: "approved",
        title: "Leave request approved",
        message: `Your leave request for ${leaveRequest.totalDays} day(s) was approved${returnedDays ? `. ${returnedDays} day(s) deducted earlier for absence were returned` : ""}`,
        link: `/dashboard/leave?openId=${leaveRequest._id}`,
      });
    } catch (notifyErr) {
      console.error("[leave/approve] notification failed (approval itself succeeded):", notifyErr);
    }
  } catch (err: any) {
    console.error("[leave/approve]", err);
    res.status(500).json({ message: "Server error" });
  }
}
// ─── Manager: Reject Leave Request ────────────────────────────────────────────
// PATCH /api/leaves/:id/reject

export async function rejectLeaveRequest(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const userId = (req as any).userId;
    const accountType = (req as any).accountType;
    const { reviewNote } = req.body;

    const found = await findDecidableRequest(req);

    if (!found) {
      res.status(404).json({ message: "Leave request not found or not assigned to you" });
      return;
    }
    if (found.status !== "pending") {
      res.status(400).json({ message: `Request is already ${found.status}` });
      return;
    }

    const requestedById = found.requestedBy.toString();

    // Any absence already deducted for these dates stays: the leave was refused.
    const leaveRequest = await LeaveRequest.findOneAndUpdate(
      { _id: found._id, status: "pending" },
      {
        $set: {
          status: "rejected",
          reviewerId: userId,
          reviewerModel: accountType === "owner" ? "User" : "TeamMember",
          reviewNote: reviewNote ?? null,
          reviewedAt: new Date(),
        },
      },
      { returnDocument: "after" },
    );
    if (!leaveRequest) {
      res.status(400).json({ message: "Request has already been processed" });
      return;
    }

    const populated = await leaveRequest.populate([
      { path: "requestedBy", select: "name email role", populate: { path: "role", select: "name" } },
      { path: "leaveTypeId", select: "name color" },
      { path: "reviewerId", select: "name email" },
    ]);

    res.json({ message: "Leave request rejected", leaveRequest: populated });

    try {
      await createActivityNotification({
        workspaceId: String(leaveRequest.workspaceId),
        actorId: String(userId),
        baseRecipientIds: [requestedById],
        module: "leaveRequest",
        entityId: String(leaveRequest._id),
        event: "rejected",
        title: "Leave request rejected",
        message: `Your leave request for ${leaveRequest.totalDays} day(s) was rejected`,
        link: `/dashboard/leave?openId=${leaveRequest._id}`,
      });
    } catch (notifyErr) {
      console.error("[leave/reject] notification failed (rejection itself succeeded):", notifyErr);
    }
  } catch (err: any) {
    console.error("[leave/reject]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Admin: Automatic Earned Leave deductions log ─────────────────────────────
// GET /api/leaves/auto-deductions?month=2026-07&memberId=xxx
// Audit trail of every automatic deduction applied by the daily job for
// unapproved absence or short working hours.
export async function getAutoDeductions(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { month, memberId } = req.query as Record<string, string | undefined>;

    const filter: Record<string, any> = { workspaceId };
    if (memberId) filter.teamMemberId = memberId;

    if (month) {
      const { from, to } = istMonthRange(month);
      filter.date = { $gte: from, $lte: to };
    }

    const deductions = await EarnedLeaveDeduction.find({ ...filter, reversedAt: null })
      .populate("teamMemberId", "name email role")
      .populate("leaveTypeId", "name color")
      .sort({ date: -1 });

    const totalDaysDeducted = deductions.reduce((sum, d) => sum + d.amount, 0);

    res.json({
      total: deductions.length,
      totalDaysDeducted: Math.round(totalDaysDeducted * 100) / 100,
      deductions,
    });
  } catch (err: any) {
    console.error("[leave/getAutoDeductions]", err);
    res.status(500).json({ message: "Server error" });
  }
}
// ─── Reviewer: My review history (approved/rejected by me) ───────────────────
// GET /api/leaves/reviewed
export async function getReviewedRequests(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const userId = (req as any).userId;
    const accountType = (req as any).accountType;
    const reviewerModel = accountType === "owner" ? "User" : "TeamMember";

    const requests = await LeaveRequest.find({
      reviewerId: userId,
      reviewerModel,
      status: { $in: ["approved", "rejected"] },
    })
      .populate({
        path: "requestedBy",
        select: "name email role",
        populate: { path: "role", select: "name" },
      })
      .populate("leaveTypeId", "name color")
      .sort({ reviewedAt: -1 });

    res.json({ total: requests.length, requests });
  } catch (err: any) {
    console.error("[leave/reviewed]", err);
    res.status(500).json({ message: "Server error" });
  }
}
// ─── Admin: Manual Leave Balance Adjustment ──────────────────────────────────
// POST /api/leaves/adjust
// Lets an owner/admin manually credit (or deduct) N days of a specific leave
// type for a specific team member — e.g. a one-off bonus, or a correction.
// Distinct from the automatic monthly accrual / daily auto-deduction jobs;
// every call is logged to LeaveAdjustment for an audit trail.
export async function adjustLeaveBalance(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const actorId = (req as any).userId;
    const actorType = (req as any).accountType; // 'owner' | 'member'
    const { teamMemberId, leaveTypeId, days, note, year: yearInput } = req.body;

    if (!teamMemberId || !leaveTypeId) {
      res.status(400).json({ message: "teamMemberId and leaveTypeId are required" });
      return;
    }
    const daysNum = Number(days);
    if (!Number.isFinite(daysNum) || daysNum === 0) {
      res.status(400).json({ message: "days must be a non-zero number" });
      return;
    }

    const member = await TeamMember.findOne({ _id: teamMemberId, invitedBy: workspaceId });
    if (!member) {
      res.status(404).json({ message: "Team member not found in this workspace" });
      return;
    }

    const leaveType = await LeaveType.findOne({ _id: leaveTypeId, workspaceId });
    if (!leaveType) {
      res.status(404).json({ message: "Leave type not found in this workspace" });
      return;
    }

    const year = Number(yearInput) || new Date().getFullYear();

    // Make sure a balance doc exists for this member/type/year first.
    await LeaveBalance.findOneAndUpdate(
      { teamMemberId, leaveTypeId, year },
      {
        $setOnInsert: {
          workspaceId,
          teamMemberId,
          leaveTypeId,
          year,
          allocated: 0,
          carriedOver: 0,
          used: 0,
        },
      },
      { upsert: true },
    );

    const current = await LeaveBalance.findOne({ teamMemberId, leaveTypeId, year });
    if (!current) {
      res.status(500).json({ message: "Could not create balance record" });
      return;
    }

    // Floor at 0 — never let a deduction push allocated negative.
    const newAllocated = Math.max(0, Math.round((current.allocated + daysNum) * 100) / 100);
    current.allocated = newAllocated;
    await current.save();

    await LeaveAdjustment.create({
      workspaceId,
      teamMemberId,
      leaveTypeId,
      year,
      days: daysNum,
      note,
      adjustedBy: actorId,
      adjustedByModel: actorType === "owner" ? "User" : "TeamMember",
    });

    res.json({
      message: "Leave balance adjusted",
      balance: {
        allocated: current.allocated,
        carriedOver: current.carriedOver,
        used: current.used,
        remaining: Math.max(0, current.allocated + current.carriedOver - current.used),
      },
    });
  } catch (err: any) {
    console.error("[leave/adjustBalance]", err);
    res.status(500).json({ message: "Server error" });
  }
}

// ─── Admin: Manual Adjustment Audit Log ──────────────────────────────────────
// GET /api/leaves/adjustments
export async function getLeaveAdjustments(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { memberId } = req.query as Record<string, string | undefined>;

    const filter: Record<string, any> = { workspaceId };
    if (memberId) filter.teamMemberId = memberId;

    const adjustments = await LeaveAdjustment.find(filter)
      .populate("teamMemberId", "name email")
      .populate("leaveTypeId", "name color")
      .sort({ createdAt: -1 });

    res.json({ total: adjustments.length, adjustments });
  } catch (err: any) {
    console.error("[leave/getAdjustments]", err);
    res.status(500).json({ message: "Server error" });
  }
}
