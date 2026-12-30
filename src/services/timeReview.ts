import TeamMember from '../models/TeamMember';

/**
 * Who approves a person's time: their reporting manager, else the workspace
 * owner. Identical to Leave, WFH and attendance corrections, so a member has ONE
 * approver however many projects they touch. Never null - an unroutable entry
 * would be invisible to everyone.
 */
export async function resolveReviewer(
  workspaceId: string,
  memberId: any,
  memberModel: string,
): Promise<{ id: any; model: 'User' | 'TeamMember' }> {
  if (memberModel === 'TeamMember') {
    const member = await TeamMember.findById(memberId).select('reportingManager reportingManagerModel').lean();
    const mgrId = (member as any)?.reportingManager;
    const mgrModel = (member as any)?.reportingManagerModel;
    // Self-approval is rejected here as well as avoided in resolution.
    if (mgrId && String(mgrId) !== String(memberId)) {
      return { id: mgrId, model: (mgrModel as any) || 'TeamMember' };
    }
  }
  return { id: workspaceId, model: 'User' };
}
