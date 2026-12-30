import { Request } from 'express';
import TeamMember from '../models/TeamMember';

// ─── Shared record-visibility logic ────────────────────────────────────────
// Used by any CRM record module (Leads, Deals, ...) where visibility should be:
//   1. The workspace owner (User account) — always sees everything.
//   2. A team member whose Role has accessLevel "Admin" — sees everything.
//   3. Any other team member — only records assigned/owned by themselves, or
//      by someone in their reporting chain (direct + indirect reports).

/** Self + every team member below `rootMemberId` in the reporting chain, at any depth. */
export async function getReportingSubtreeIds(rootMemberId: string, workspaceId: string): Promise<string[]> {
  const visited = new Set<string>([String(rootMemberId)]);
  let frontier = [String(rootMemberId)];

  // Depth cap is just a safety net against unexpected cyclic data — normal orgs are far shallower.
  for (let depth = 0; depth < 25 && frontier.length > 0; depth++) {
    const reports = await TeamMember.find({
      invitedBy:             workspaceId,
      reportingManagerModel: 'TeamMember',
      reportingManager:      { $in: frontier },
    }).select('_id').lean();

    const newIds = reports
      .map(r => String(r._id))
      .filter(id => !visited.has(id));

    if (newIds.length === 0) break;
    newIds.forEach(id => visited.add(id));
    frontier = newIds;
  }

  return Array.from(visited);
}

/**
 * Returns the Mongo filter a request is allowed to see records of a given module through.
 * Owners (and any non-member account type, e.g. superadmin) get back just `{ workspaceId }`.
 * Admin-accessLevel members also get the unrestricted filter.
 * Everyone else gets `{ workspaceId, [modelField]: modelValue, [idField]: { $in: [...] } }`.
 *
 * `idField`/`modelField` let callers point this at whichever pair of fields carries the
 * assignee on their model — e.g. `assignedToId`/`assignedToModel` for Leads, `ownerId`/`ownerModel` for Deals.
 */
export async function getAssigneeAccessFilter(
  req: Request,
  workspaceId: string,
  idField: string,
  modelField: string,
): Promise<Record<string, any>> {
  const baseFilter: Record<string, any> = { workspaceId };

  if ((req as any).accountType !== 'member') return baseFilter;

  const memberId = (req as any).userId;
  const member = await TeamMember.findById(memberId).populate('role', 'accessLevel').lean();
  const accessLevel = (member?.role as any)?.accessLevel;
  if (accessLevel === 'Admin') return baseFilter;

  const visibleIds = await getReportingSubtreeIds(String(memberId), workspaceId);
  return {
    ...baseFilter,
    [modelField]: 'TeamMember',
    [idField]:    { $in: visibleIds },
  };
}
