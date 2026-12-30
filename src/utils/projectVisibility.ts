import { Request } from 'express';
import TeamMember from '../models/TeamMember';
import Project from '../models/Project';

/**
 * Who can see which projects.
 *
 * This deliberately does NOT use `getAssigneeAccessFilter` (utils/recordVisibility.ts),
 * the reporting-subtree model Leads and Deals use. That is an intentional
 * deviation, not an oversight:
 *
 *   Sales records are *owned* — a rep sees their own pipeline and their
 *   reports'. Project work is *collaborative* — a developer needs to see their
 *   designer's tasks even though neither reports to the other. Forcing the
 *   reporting chain onto projects would make the module unusable.
 *
 * So: owner and Admin-accessLevel members see everything; everyone else sees
 * projects they're a member of, plus any project left at the default
 * `visibility: 'workspace'`.
 *
 * See PROJECT_MANAGEMENT_PLAN.md §3.
 */
export async function getProjectAccessFilter(
  req: Request,
  workspaceId: string,
): Promise<Record<string, any>> {
  const base: Record<string, any> = { workspaceId, isDeleted: false };

  // Owners (and any non-member account type) are unrestricted.
  if ((req as any).accountType !== 'member') return base;

  const memberId = (req as any).userId;
  const member = await TeamMember.findById(memberId).populate('role', 'accessLevel').lean();
  if ((member?.role as any)?.accessLevel === 'Admin') return base;

  return {
    ...base,
    $or: [
      { visibility: 'workspace' },
      { 'members.memberId': memberId },
      { ownerId: memberId },
    ],
  };
}

/**
 * Can this caller *see* the project at all? Returns the project document
 * (lean) or null. Use before any project-scoped read.
 */
export async function findVisibleProject(
  req: Request,
  workspaceId: string,
  projectId: string,
): Promise<any | null> {
  const filter = await getProjectAccessFilter(req, workspaceId);
  return Project.findOne({ ...filter, _id: projectId }).lean();
}

/**
 * Workspace owner, or a member whose role has the Admin access level — the
 * two kinds of account that see and change every project. Memoised on the
 * request: list endpoints ask once per row.
 */
export async function isOwnerOrAdmin(req: Request): Promise<boolean> {
  if ((req as any).accountType !== 'member') return true;
  const cached = (req as any)._pmIsAdmin;
  if (typeof cached === 'boolean') return cached;
  const member = await TeamMember.findById((req as any).userId).populate('role', 'accessLevel').lean();
  const admin = (member?.role as any)?.accessLevel === 'Admin';
  (req as any)._pmIsAdmin = admin;
  return admin;
}

/**
 * Whose time entries the caller may READ. The workspace owner and Admin-level
 * members: anyone's. Everyone else: their own, plus entries submitted to THEM
 * for approval (they are the stamped reviewer — the approvals screen needs
 * those). Returns an extra condition to AND into a TimeLog filter, or null.
 *
 * Passing someone else's memberId used to return every entry that person had,
 * on any project, to any member holding timesheets:read.
 */
export async function timeLogReadScope(req: Request): Promise<Record<string, any> | null> {
  if (await isOwnerOrAdmin(req)) return null;
  const me = String((req as any).userId);
  return { $or: [{ memberId: me }, { reviewerId: me }] };
}

export type ProjectWriteLevel = 'member' | 'manage';

/**
 * Can this caller *change* the project?
 *
 * - 'manage'  — settings, members, columns, delete, archive. Workspace owner,
 *               Admin-accessLevel member, the project owner, or a member whose
 *               projectRole is 'manager'.
 * - 'member'  — ordinary content writes. The above, plus anyone whose
 *               projectRole is 'member'. A 'viewer' never passes.
 *
 * Seeing a workspace-visible project does NOT imply being able to write to it —
 * that is why this is a separate check from getProjectAccessFilter.
 */
export async function canWriteProject(
  req: Request,
  project: any,
  level: ProjectWriteLevel = 'member',
): Promise<boolean> {
  const accountType = (req as any).accountType;
  if (accountType !== 'member') return true; // workspace owner

  const userId = String((req as any).userId);

  const teamMember = await TeamMember.findById(userId).populate('role', 'accessLevel').lean();
  if ((teamMember?.role as any)?.accessLevel === 'Admin') return true;

  if (String(project.ownerId) === userId) return true;

  const entry = (project.members || []).find((m: any) => String(m.memberId) === userId);
  if (!entry) return false;
  if (entry.projectRole === 'manager') return true;
  return level === 'member' && entry.projectRole === 'member';
}