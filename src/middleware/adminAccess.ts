import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import AdminStaff from '../models/AdminStaff';
import { AdminAction, PermissionMap, hasAdminPermission } from '../config/adminPermissions';
import { requireAnyRole, requirePermission, PermissionAction } from './auth';

/**
 * Access control for the platform admin panel (CRM-Admin).
 *
 * Two kinds of people can call admin endpoints:
 *   - super admin  (accountType 'superadmin') – full access, never scoped by module
 *   - admin staff  (accountType 'staff')      – only the modules/actions granted to them
 *
 * Staff tokens are rejected by the regular requireAuth (see middleware/auth.ts), so a staff
 * login is useless everywhere except routes that explicitly use the guards below.
 * The staff record is re-read on every request, so deactivating someone or changing their
 * permissions takes effect immediately, not at their next login.
 */

export interface AdminStaffContext {
  id: string;
  name: string;
  email: string;
  type: 'staff' | 'author';
  permissions: PermissionMap;
  ownPostsOnly: boolean;
  blogAuthor?: string;
  visibleAuthors: string[];
}

type Pair = [module: string, action: AdminAction];

function deny(res: Response, status: number, message: string, code?: string): void {
  res.status(status).json(code ? { message, code } : { message });
}

/** Verifies the token and loads the actor. Returns false (after responding) if access is refused. */
async function authenticateAdmin(req: Request, res: Response): Promise<boolean> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) { deny(res, 401, 'No token provided'); return false; }

  let payload: { id: string; accountType?: string; tv?: number };
  try {
    payload = jwt.verify(header.slice(7), process.env.JWT_SECRET!) as typeof payload;
  } catch {
    deny(res, 401, 'Invalid or expired token');
    return false;
  }

  (req as any).userId = payload.id;
  (req as any).workspaceId = undefined; // platform level, never part of a workspace

  if (payload.accountType === 'superadmin') {
    (req as any).accountType = 'superadmin';
    return true;
  }

  if (payload.accountType === 'staff') {
    const staff = await AdminStaff.findById(payload.id)
      .select('name email type permissions isActive ownPostsOnly blogAuthor visibleAuthors tokenVersion')
      .lean();
    if (!staff || (staff.tokenVersion ?? 0) !== (payload.tv ?? 0)) {
      deny(res, 401, 'Your session has expired. Please sign in again.');
      return false;
    }
    if (!staff.isActive) {
      deny(res, 403, 'Your account has been deactivated. Contact the super admin.', 'ADMIN_ACCOUNT_DEACTIVATED');
      return false;
    }
    (req as any).accountType = 'staff';
    (req as any).adminStaff = {
      id: String(staff._id),
      name: staff.name,
      email: staff.email,
      type: staff.type,
      permissions: (staff.permissions || {}) as PermissionMap,
      ownPostsOnly: !!staff.ownPostsOnly,
      blogAuthor: staff.blogAuthor ? String(staff.blogAuthor) : undefined,
      visibleAuthors: (staff.visibleAuthors || []).map(String),
    } satisfies AdminStaffContext;
    return true;
  }

  deny(res, 403, 'Admin access required');
  return false;
}

/** Any signed-in super admin or active staff member (no module check) — e.g. GET /me. */
export function requireAdminAccess(req: Request, res: Response, next: NextFunction): void {
  authenticateAdmin(req, res)
    .then((ok) => { if (ok) next(); })
    .catch((err) => { console.error('[adminAccess]', err); deny(res, 500, 'Server error'); });
}

function allowed(req: Request, pairs: Pair[]): boolean {
  if ((req as any).accountType === 'superadmin') return true;
  const staff = (req as any).adminStaff as AdminStaffContext | undefined;
  return !!staff && pairs.some(([m, a]) => hasAdminPermission(staff.permissions, m, a));
}

/** Super admin always passes; staff need `action` on `module`. */
export function requireAdminPermission(module: string, action: AdminAction) {
  return requireAnyAdminPermission([[module, action]]);
}

/** Passes if the staff member holds ANY of the listed (module, action) pairs. */
export function requireAnyAdminPermission(pairs: Pair[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    authenticateAdmin(req, res)
      .then((ok) => {
        if (!ok) return;
        if (!allowed(req, pairs)) {
          const [m, a] = pairs[0];
          deny(res, 403, `You don't have permission to ${a} ${m}.`, 'ADMIN_PERMISSION_DENIED');
          return;
        }
        next();
      })
      .catch((err) => { console.error('[adminAccess]', err); deny(res, 500, 'Server error'); });
  };
}

/** Super admin, or staff holding the Publish permission on `module` ('blog' | 'glossary'). */
export function canPublish(req: Request, module: string): boolean {
  const staff = getAdminStaff(req);
  if (!staff) return true; // not a staff account → the super admin (route guards already refused everyone else)
  return hasAdminPermission(staff.permissions, module, 'publish');
}

export const PUBLISH_DENIED_MESSAGE =
  'You can save drafts, but publishing, scheduling or unpublishing needs the Publish permission.';

/** The staff context for this request, or undefined for the super admin. */
export function getAdminStaff(req: Request): AdminStaffContext | undefined {
  return (req as any).adminStaff;
}

/**
 * When set, this person may only see/touch blog posts they created (author accounts).
 * Returns their id, or null for the super admin and for staff without the restriction.
 */
export function ownPostsScope(req: Request): string | null {
  const staff = getAdminStaff(req);
  return staff?.ownPostsOnly ? staff.id : null;
}

const toId = (v: string): any => (mongoose.Types.ObjectId.isValid(v) ? new mongoose.Types.ObjectId(v) : v);

/**
 * Which blog posts this person may see/edit, as a MongoDB filter fragment, or null for "all posts".
 * Restricted people see the posts they created plus posts bylined to any author they were granted
 * (default: none). The super admin, and staff without the restriction, get null.
 */
export function postScopeFilter(req: Request): Record<string, unknown> | null {
  const staff = getAdminStaff(req);
  if (!staff?.ownPostsOnly) return null;
  const clauses: Record<string, unknown>[] = [{ createdBy: toId(staff.id) }];
  if (staff.visibleAuthors?.length) clauses.push({ author: { $in: staff.visibleAuthors.map(toId) } });
  return clauses.length === 1 ? clauses[0] : { $or: clauses };
}

/** Same rule for a single loaded post (works with a populated or a plain `author`). */
export function postVisible(req: Request, post: any): boolean {
  const staff = getAdminStaff(req);
  if (!staff?.ownPostsOnly) return true;
  if (String(post?.createdBy) === staff.id) return true;
  const authorId = String(post?.author?._id ?? post?.author ?? '');
  return !!authorId && (staff.visibleAuthors || []).includes(authorId);
}

/** The BlogAuthor profile this account is linked to, if any — posts are bylined to it. */
export function linkedBlogAuthor(req: Request): string | null {
  return getAdminStaff(req)?.blogAuthor ?? null;
}

/**
 * For the routes that customers AND the platform side share (support tickets, hire services).
 *
 *   - Staff token  → must hold `adminModule:adminAction`; then the request is treated exactly like the
 *                    super admin's (so the controller shows every workspace's tickets, and replies are
 *                    posted from the support side). The comment is attributed to the staff member.
 *   - Anyone else  → the existing behaviour: requireAnyRole + the workspace permission check.
 */
export function requireAnyRoleOrStaff(
  workspaceModule: string,
  workspaceAction: PermissionAction,
  adminModule: string,
  adminAction: AdminAction,
) {
  const adminGuard = requireAdminPermission(adminModule, adminAction);
  const workspaceGuard = requirePermission(workspaceModule, workspaceAction);
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization;
    const claimed = header?.startsWith('Bearer ') ? (jwt.decode(header.slice(7)) as { accountType?: string } | null) : null;
    if (claimed?.accountType === 'staff') {
      // Only used to pick the chain: adminGuard fully verifies the signature and the staff record.
      adminGuard(req, res, () => {
        (req as any).accountType = 'superadmin';
        next();
      });
      return;
    }
    requireAnyRole(req, res, () => { void workspaceGuard(req, res, next); });
  };
}
