import mongoose from 'mongoose';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import LeaveRequest from '../models/LeaveRequest';
import { todayISTDate } from '../utils/istDate';
import { grants } from '../utils/permissionKey';

// ─── Lead auto-assignment (round robin across Managers) ───────────────────────
// Tier 1 of a two-tier handoff: a new lead with no explicit owner/assignee is
// round-robin'd to a Manager-access team member who has leads:write permission.
// The Manager then manually reassigns it to a specific teammate based on
// capability via the existing PATCH /:id/assign endpoint (unrestricted by
// design — see leads_module_design memory).
//
// Off by default per workspace (User.leadAutoAssign.enabled).

export interface EligibleAssignee {
  _id: mongoose.Types.ObjectId;
  name: string;
}

/**
 * Managers eligible to receive an auto-assigned lead right now:
 *   - active, non-deleted TeamMember
 *   - Role.accessLevel === 'Manager'
 *   - resolved permissions include leads:write
 *   - not on approved leave today (IST calendar day)
 * Sorted by _id for a stable round-robin ordering.
 */
export async function getEligibleAssignees(workspaceId: string): Promise<EligibleAssignee[]> {
  const members = await TeamMember.find({
    invitedBy: workspaceId,
    status:    'active',
    isDeleted: { $ne: true },
  })
    .select('_id name permissions role')
    .populate('role', 'accessLevel')
    .lean();

  const managers = members.filter((m: any) => {
    if (m.role?.accessLevel !== 'Manager') return false;
    return grants(m.permissions, 'leads', 'write');
  });

  if (managers.length === 0) return [];

  const today = todayISTDate();
  const onLeaveIds = await LeaveRequest.find({
    workspaceId,
    status:      'approved',
    startDate:   { $lte: today },
    endDate:     { $gte: today },
    requestedBy: { $in: managers.map((m: any) => m._id) },
  }).distinct('requestedBy');

  const onLeaveSet = new Set(onLeaveIds.map((id: any) => String(id)));

  return managers
    .filter((m: any) => !onLeaveSet.has(String(m._id)))
    .map((m: any) => ({ _id: m._id, name: m.name }))
    .sort((a, b) => String(a._id).localeCompare(String(b._id)));
}

/**
 * Picks the next eligible Manager for a new lead using round robin, persisting
 * the cursor on the workspace (User.leadAutoAssign.lastAssignedMemberId).
 * Returns null if there is no eligible Manager right now — caller should fall
 * back to the existing default-to-owner behavior and note that explicitly.
 */
export async function pickNextAssignee(workspaceId: string): Promise<EligibleAssignee | null> {
  const pool = await getEligibleAssignees(workspaceId);
  if (pool.length === 0) return null;

  const workspace = await User.findById(workspaceId).select('leadAutoAssign').lean();
  const lastId = workspace?.leadAutoAssign?.lastAssignedMemberId
    ? String(workspace.leadAutoAssign.lastAssignedMemberId)
    : null;

  const lastIndex = lastId ? pool.findIndex((m) => String(m._id) === lastId) : -1;
  const next = pool[(lastIndex + 1) % pool.length];

  await User.findByIdAndUpdate(workspaceId, {
    $set: { 'leadAutoAssign.lastAssignedMemberId': next._id },
  });

  return next;
}

/** Whether lead auto-assign is turned on for this workspace. */
export async function isLeadAutoAssignEnabled(workspaceId: string): Promise<boolean> {
  const workspace = await User.findById(workspaceId).select('leadAutoAssign').lean();
  return !!workspace?.leadAutoAssign?.enabled;
}
