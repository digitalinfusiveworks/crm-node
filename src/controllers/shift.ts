import { Request, Response } from "express";
import Shift from "../models/Shift";
import TeamMember from "../models/TeamMember";
import { createActivityNotification } from "../services/notificationService";

export const DEFAULT_SHIFT = {
  name: "General Shift",
  startTime: "09:00",
  endTime: "18:00",
};

// ─── Create shift ────────────────────────────────────────────────────────────
export async function createShift(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const {
      name,
      startTime,
      endTime,
      workDays,
      gracePeriodMinutes,
      isDefault,
    } = req.body;

    // If marking as default, unset any existing default first
    if (isDefault) {
      await Shift.updateMany(
        { createdBy: workspaceId, isDefault: true },
        { isDefault: false },
      );
    }

    const shift = await Shift.create({
      createdBy: workspaceId,
      name,
      startTime,
      endTime,
      workDays: workDays ?? [1, 2, 3, 4, 5],
      gracePeriodMinutes: gracePeriodMinutes ?? 0,
      isDefault: isDefault ?? false,
    });

    res.status(201).json({ message: "Shift created", shift });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── List shifts ─────────────────────────────────────────────────────────────
export async function listShifts(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const shifts = await Shift.find({
      createdBy: workspaceId,
      isDeleted: { $ne: true },
    }).sort({ isDefault: -1, createdAt: 1 });
    res.json({ shifts });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Update shift ─────────────────────────────────────────────────────────────
export async function updateShift(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const shift = await Shift.findOne({
      _id: req.params.id,
      createdBy: workspaceId,
      isDeleted: { $ne: true },
    });
    if (!shift) {
      res.status(404).json({ message: "Shift not found" });
      return;
    }

    const {
      name,
      startTime,
      endTime,
      workDays,
      gracePeriodMinutes,
      isDefault,
    } = req.body;

    if (isDefault && !shift.isDefault) {
      await Shift.updateMany(
        { createdBy: workspaceId, isDefault: true },
        { isDefault: false },
      );
    }

    if (name !== undefined) shift.name = name;
    if (startTime !== undefined) shift.startTime = startTime;
    if (endTime !== undefined) shift.endTime = endTime;
    if (workDays !== undefined) shift.workDays = workDays;
    if (gracePeriodMinutes !== undefined)
      shift.gracePeriodMinutes = gracePeriodMinutes;
    if (isDefault !== undefined) shift.isDefault = isDefault;

    await shift.save();
    res.json({ message: "Shift updated", shift });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Delete shift ─────────────────────────────────────────────────────────────
export async function deleteShift(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const shift = await Shift.findOne({
      _id: req.params.id,
      createdBy: workspaceId,
      isDeleted: { $ne: true },
    });
    if (!shift) {
      res.status(404).json({ message: "Shift not found" });
      return;
    }

    // Unassign this shift from any team members — they'll fall back to default
    await TeamMember.updateMany(
      { invitedBy: workspaceId, shiftId: shift._id },
      { shiftId: null },
    );

    shift.isDeleted = true;
    shift.deletedAt = new Date();
    await shift.save();
    res.json({ message: "Shift deleted" });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Assign shift to a team member ───────────────────────────────────────────
export async function assignShift(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const actorId = (req as any).userId;
    const { memberId } = req.params;
    const { shiftId } = req.body; // null to revert to default

    const member = await TeamMember.findOne({
      _id: memberId,
      invitedBy: workspaceId,
    });
    if (!member) {
      res.status(404).json({ message: "Team member not found" });
      return;
    }

    if (shiftId) {
      const shift = await Shift.findOne({
        _id: shiftId,
        createdBy: workspaceId,
        isDeleted: { $ne: true },
      });
      if (!shift) {
        res.status(404).json({ message: "Shift not found" });
        return;
      }
    }

    member.shiftId = shiftId ?? null;
    await member.save();

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String(actorId),
      baseRecipientIds: [String(member._id)],
      event: "shift-changed",
      title: "Your shift assignment changed",
      message: shiftId
        ? "Your shift assignment was updated"
        : "Your shift assignment was removed — you are now on the default shift",
      link: `/dashboard/team/invite?openId=${member._id}`,
    });

    res.json({
      message: shiftId
        ? "Shift assigned"
        : "Shift assignment removed (will use default)",
      member,
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// ─── Helper: resolve effective shift for a member ────────────────────────────
// Used by attendance controller — exported for reuse
export async function resolveShift(memberId: string, workspaceId: string) {
  const member = await TeamMember.findById(memberId).populate("shiftId");
  if (member?.shiftId) {
    return member.shiftId as any; // populated Shift doc
  }
  // Fall back to workspace default shift
  const defaultShift = await resolveCanonicalDefaultShift(workspaceId);
  if (defaultShift) return defaultShift;
  // Ultimate fallback: built-in general shift
  return {
    name: DEFAULT_SHIFT.name,
    startTime: DEFAULT_SHIFT.startTime,
    endTime: DEFAULT_SHIFT.endTime,
  };
}


export async function resolveCanonicalDefaultShift(workspaceId: string) {
  const candidates = await Shift.find({
    createdBy: workspaceId,
    isDefault: true,
    isDeleted: { $ne: true },
  }).sort({ createdAt: 1 });

  if (candidates.length > 1) {
    await Shift.updateMany(
      { _id: { $in: candidates.slice(1).map((s) => s._id) } },
      { isDefault: false },
    );
  }

  return candidates[0] ?? null;
}

// ─── Helper: find-or-create the workspace's default shift ───────────────────
// Used by the attendance-settings endpoint (auth.ts) so "Weekly Off" in
// Settings has a real Shift.workDays to read/write — never silently flips an
// EXISTING shift's isDefault flag, only creates a fresh one when none exists.
export async function ensureDefaultShift(ownerId: string) {
  const existing = await resolveCanonicalDefaultShift(ownerId);
  if (existing) return existing;

  return Shift.create({
    createdBy: ownerId,
    name: DEFAULT_SHIFT.name,
    startTime: DEFAULT_SHIFT.startTime,
    endTime: DEFAULT_SHIFT.endTime,
    workDays: [1, 2, 3, 4, 5],
    isDefault: true,
  });
}

// ─── Helper: the workspace's current weekly-off days ─────────────────────────
// Derived as the inverse of the default shift's workDays (0=Sun … 6=Sat).
// Falls back to Mon–Fri (i.e. Sat+Sun off) when no default shift exists yet —
// same fallback DEFAULT_WORK_DAYS used elsewhere (resolveShift, attendance.ts).
export async function getWorkspaceWeeklyOffDays(
  workspaceId: string,
): Promise<number[]> {
  const defaultShift = await resolveCanonicalDefaultShift(workspaceId);
  const workDays = defaultShift?.workDays ?? [1, 2, 3, 4, 5];
  return [0, 1, 2, 3, 4, 5, 6].filter((d) => !workDays.includes(d));
}