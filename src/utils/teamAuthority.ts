/**
 * Who may hand out (or change) Admin-level authority.
 *
 * `requirePermission('team', 'write' | 'update')` only says "this caller may use the team screens". It never
 * said how far they may go, so a Manager (the default Manager role has team read/write/update) could promote
 * themselves — or anyone — to an Admin-level role and take over the workspace. These helpers close that gap:
 * only the workspace owner or a member whose own role is Admin-level may assign, create, edit or demote
 * Admin-level roles, or change/suspend/archive a member who already holds one. Nobody below Admin may change
 * their own role or permissions.
 */
import { Request } from 'express';
import TeamMember from '../models/TeamMember';
import Role from '../models/Role';

export interface Authority {
  /** Workspace owner, or a member whose role is Admin-level. */
  isAdmin: boolean;
  /** The caller's own TeamMember id (null for owners). */
  selfMemberId: string | null;
}

export async function authorityOf(req: Request): Promise<Authority> {
  const r: any = req;
  if (r.accountType !== 'member') return { isAdmin: true, selfMemberId: null };
  const me: any = await TeamMember.findById(r.userId).select('role').populate('role', 'accessLevel').lean();
  return { isAdmin: me?.role?.accessLevel === 'Admin', selfMemberId: String(r.userId) };
}

export const FORBIDDEN_ADMIN = 'Only the workspace owner or an Admin can assign or change Admin-level access.';
export const FORBIDDEN_SELF = 'You cannot change your own role or permissions. Ask the workspace owner or an Admin.';

/** Is this role id an Admin-level role in the workspace? (unknown / deleted role → false) */
export async function isAdminRole(roleId: any, workspaceId: any): Promise<boolean> {
  if (!roleId) return false;
  const role: any = await Role.findOne({ _id: roleId, workspaceId, isDeleted: { $ne: true } }).select('accessLevel').lean();
  return role?.accessLevel === 'Admin';
}
