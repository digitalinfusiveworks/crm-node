import User from '../models/User';
import { pickNextAssignee } from './leadAssignmentService';
import { createActivityNotification } from './notificationService';

// ─── Auto-convert to lead ─────────────────────────────────────────────────────
// Workspace switch (User.leadAutoConvert.enabled, off by default). When on,
// every website form, appointment and popup submission becomes a CRM lead and
// goes to a Manager (round robin, skipping Managers on leave). With no eligible
// Manager it stays with the workspace owner.

export type LeadAssignee = { id: string; model: 'TeamMember' };

export async function isAutoConvertEnabled(workspaceId: string): Promise<boolean> {
  try {
    const workspace: any = await User.findById(workspaceId).select('leadAutoConvert').lean();
    return !!workspace?.leadAutoConvert?.enabled;
  } catch (err: any) {
    console.error('[lead-auto-convert] could not read the setting:', err?.message);
    return false;
  }
}

export async function pickManager(workspaceId: string): Promise<LeadAssignee | null> {
  const next = await pickNextAssignee(workspaceId);
  return next ? { id: String(next._id), model: 'TeamMember' } : null;
}

/** Runs after a public submission is saved. Never throws: the visitor's
 *  submission must not fail because a lead couldn't be created. */
export async function autoConvert(
  workspaceId: string,
  sourceName: string,
  convert: (assignee: LeadAssignee | null) => Promise<any>,
): Promise<void> {
  try {
    if (!(await isAutoConvertEnabled(workspaceId))) return;
    const assignee = await pickManager(workspaceId);
    const lead = await convert(assignee);
    if (assignee && lead) {
      await createActivityNotification({
        workspaceId,
        baseRecipientIds: [assignee.id],
        module: 'lead',
        entityId: String(lead._id),
        event: 'assigned',
        title: 'Lead assigned to you',
        message: `${lead.name} came in from "${sourceName}"`,
        link: `/dashboard/leads?openId=${lead._id}`,
      });
    }
  } catch (err: any) {
    // The row stays unconverted and can be converted by hand from the list.
    console.error(`[lead-auto-convert] ${sourceName}:`, err?.message);
  }
}
