import { Request } from 'express';
import IdentityDocument from '../models/IdentityDocument';
import TeamMember from '../models/TeamMember';
import { getReportingSubtreeIds } from '../utils/recordVisibility';
import { grants } from '../utils/permissionKey';

/**
 * File types a browser can safely show inline. Anything else (zip, docx, ...)
 * is only ever offered as a download. Kept to images + PDF on purpose: those
 * can't run script, unlike HTML/SVG.
 */
export const PREVIEWABLE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];

export function isPreviewableMime(mime?: string | null): boolean {
  return !!mime && PREVIEWABLE_MIME_TYPES.includes(String(mime).toLowerCase());
}

/**
 * Who may open an identity-document file (PAN / Aadhaar / licence / passport scan)?
 *
 * Until now ANY logged-in person in the workspace who knew a file id could fetch
 * it. These are the most sensitive files in the system, so this mirrors exactly
 * who can already see the same employee's documents elsewhere in the app:
 *
 *   - the workspace owner
 *   - the employee themself (and whoever uploaded the file, before it is saved)
 *   - Admin-level members
 *   - reviewers with `onboarding` read access, within their reporting subtree
 *     (same rule as the Onboarding Review queue)
 *   - members with `employees` read access (same rule as the directory profile:
 *     Executives never, Managers only within their reporting subtree)
 */
export async function canAccessIdentityFile(
  req: Request,
  file: { _id: any; workspaceId: any; uploadedBy?: any },
): Promise<boolean> {
  if ((req as any).accountType !== 'member') return true; // owner — the file lookup already scoped to their workspace

  const userId = String((req as any).userId);
  const workspaceId = String(file.workspaceId);

  if (file.uploadedBy && String(file.uploadedBy) === userId) return true;

  const doc: any = await IdentityDocument.findOne({
    workspaceId,
    $or: [{ fileId: file._id }, { fileIdBack: file._id }],
  }).select('employeeId').lean();
  if (!doc) return false; // not attached to anyone's document yet — only its uploader may see it

  const ownerId = String(doc.employeeId);
  if (ownerId === userId) return true;

  const me: any = await TeamMember.findById(userId).select('permissions role').populate('role', 'accessLevel').lean();
  const accessLevel = me?.role?.accessLevel;
  if (accessLevel === 'Admin') return true;

  const canRead = (module: string) => grants(me?.permissions, module, 'read');
  const inMySubtree = async () => (await getReportingSubtreeIds(userId, workspaceId)).includes(ownerId);

  if (canRead('onboarding') && (await inMySubtree())) return true;

  if (canRead('employees') && accessLevel !== 'Executive') {
    if (accessLevel !== 'Manager') return true;
    return inMySubtree();
  }

  return false;
}
