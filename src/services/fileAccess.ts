/**
 * Who may see or remove an uploaded file through the generic /api/files endpoints.
 * Being in the same workspace is not enough on its own.
 */
import { Request } from 'express';
import TeamMember from '../models/TeamMember';
import IdentityDocument from '../models/IdentityDocument';
import Expense from '../models/Expense';
import { findVisibleProject } from '../utils/projectVisibility';

/** The workspace owner, or a member with the Admin access level. */
export async function isOwnerOrAdmin(req: Request): Promise<boolean> {
  if ((req as any).accountType !== 'member') return true;
  const me: any = await TeamMember.findById((req as any).userId).select('role').populate('role', 'accessLevel').lean();
  return me?.role?.accessLevel === 'Admin';
}

export const isUploader = (req: Request, file: { uploadedBy?: any }): boolean =>
  !!file.uploadedBy && String(file.uploadedBy) === String((req as any).userId);

/** A project's files follow the project: no access to the project, no access to the file. */
export async function canSeeProjectFile(req: Request, file: { projectId?: any }): Promise<boolean> {
  if (!file.projectId) return true;
  return !!(await findVisibleProject(req, (req as any).workspaceId, String(file.projectId)));
}

/** Why this person may not delete this file, or null when they may. */
export async function deleteRefusal(req: Request, file: { _id: any; module: string; workspaceId: any; uploadedBy?: any }): Promise<string | null> {
  if (await isOwnerOrAdmin(req)) return null;
  if (!isUploader(req, file)) return 'Only the person who uploaded this file, the owner or an admin can delete it';
  // Uploading something is not enough to take it back once it is part of a record that others rely on.
  if (file.module === 'identityDocument'
    && await IdentityDocument.exists({ workspaceId: file.workspaceId, $or: [{ fileId: file._id }, { fileIdBack: file._id }] })) {
    return 'This file belongs to a submitted identity document. Ask the owner or an admin to remove it';
  }
  if (file.module === 'expenseDocument'
    && await Expense.exists({ workspaceId: file.workspaceId, 'documents.fileId': file._id, status: { $ne: 'DRAFT' }, isDeleted: false })) {
    return 'This file is attached to a submitted expense. Ask the owner or an admin to remove it';
  }
  return null;
}
