import TeamMember from '../models/TeamMember';
import { getWorkspaceAdminIds } from './notificationService';

/** True for an active team member whose role has Admin access. */
export async function isLeaveAdmin(userId: string): Promise<boolean> {
  const member: any = await TeamMember.findById(userId).select('role status').populate('role', 'accessLevel');
  return member?.role?.accessLevel === 'Admin' && member?.status !== 'inactive';
}

/**
 * Everyone who should hear about a pending leave: the reporting manager, the owner and every active Admin.
 * The person who applied is never included.
 */
export async function leaveApproverIds(
  workspaceId: string, reviewerId: unknown, requesterId: string,
): Promise<string[]> {
  const ids = new Set<string>([String(workspaceId)]); // the owner's user id is the workspace id
  if (reviewerId) ids.add(String(reviewerId));
  try {
    const adminIds = await getWorkspaceAdminIds(String(workspaceId));
    if (adminIds.length) {
      const active = await TeamMember.find({ _id: { $in: adminIds }, status: 'active' }).distinct('_id');
      active.forEach((id) => ids.add(String(id)));
    }
  } catch (err) {
    // The manager and owner must still be told even if the admin lookup fails.
    console.error('[leaveApprovers] could not look up admins:', err);
  }
  ids.delete(String(requesterId));
  return [...ids];
}
