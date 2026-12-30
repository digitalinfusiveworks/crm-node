/** The owner and Admins approve their own WFH requests and WFH locations. */
import Role from '../models/Role';
import TeamMember from '../models/TeamMember';
import User from '../models/User';

/** True for an active team member whose role has Admin access. */
export async function isAdminMember(member: any): Promise<boolean> {
  if (!member?.role || member.status === 'inactive') return false;
  const role: any = member.role.accessLevel ? member.role : await Role.findById(member.role).select('accessLevel');
  return role?.accessLevel === 'Admin';
}

export async function approvesOwn(userId: string, accountType: string): Promise<boolean> {
  if (accountType === 'owner') return true;
  if (accountType !== 'member') return false;
  return isAdminMember(await TeamMember.findById(userId).select('role status'));
}

/** The owner is a User, not a TeamMember, so member lookups never return them. */
export async function ownerPerson(workspaceId: string): Promise<{ _id: string; name: string; email?: string }> {
  const owner: any = await User.findById(workspaceId).select('name email');
  return { _id: String(workspaceId), name: owner?.name || 'Owner', email: owner?.email };
}
