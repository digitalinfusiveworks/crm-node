import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import { memberHasSeat } from '../services/entitlementService';
import { grants, sameModuleKey } from '../utils/permissionKey';
import { isTokenRevoked } from '../services/tokenRevocation';
import { isWorkspaceSuspended, SUSPENDED_BODY } from '../services/workspaceAccess';
import { mayUseWorkspace, holderKey, SINGLE_SESSION_BODY } from '../services/singleSession';

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ message: 'No token provided' });
    return;
  }
  try {
    const token = header.slice(7);
    const payload = jwt.verify(token, process.env.JWT_SECRET!) as {
      id: string;
      accountType?: string;
      invitedBy?: string;
      accessVersion?: number;
      iat?: number;
    };
    // A token that was signed out on purpose is dead everywhere, not just in the tab that signed out (D-07).
    if (await isTokenRevoked(token)) {
      res.status(401).json({ message: 'You have been signed out. Please log in again.' });
      return;
    }
    // Admin-panel staff logins are only valid on routes guarded by middleware/adminAccess.ts.
    // Refusing them here means a staff token can never reach workspace data.
    if (payload.accountType === 'staff') {
      res.status(403).json({ message: 'Admin staff accounts cannot use this endpoint' });
      return;
    }
    (req as any).userId = payload.id;
    (req as any).accountType = payload.accountType ?? 'owner';
    // workspaceId: for owners it's their own id, for members it's the invitedBy (owner) id.
    // Super admins are platform-level and don't belong to a workspace — leave undefined.
    if (payload.accountType === 'superadmin') {
      (req as any).workspaceId = undefined;
    } else {
      (req as any).workspaceId = payload.accountType === 'member' ? payload.invitedBy : payload.id;
    }

    // A suspended workspace is closed for the owner and every member (SuperAdmin → Workspaces).
    if (payload.accountType !== 'superadmin' && await isWorkspaceSuspended((req as any).workspaceId)) {
      res.status(403).json(SUSPENDED_BODY);
      return;
    }

    // Owners: a password reset/change signs out every session issued before it (D-06).
    if (payload.accountType !== 'member' && payload.accountType !== 'superadmin') {
      const owner: any = await User.findById(payload.id).select('passwordChangedAt').lean();
      const changed = owner?.passwordChangedAt ? Math.floor(new Date(owner.passwordChangedAt).getTime() / 1000) : 0;
      if (changed && Number(payload.iat || 0) < changed) {
        res.status(401).json({ message: 'Your password was changed. Please log in again.' });
        return;
      }
    }

    // A member's status can change after their token was issued (suspend/archive/
    // delete). Check it on every request so revocation takes effect immediately,
    // not just at next login.
    if (payload.accountType === 'member') {
      const member = await TeamMember.findById(payload.id).select('status isDeleted accessVersion passwordChangeRequired accessExpiresAt').lean();
      if (!member || member.isDeleted) {
        res.status(401).json({ message: 'Account no longer exists' });
        return;
      }
      if (member.status === 'suspended') {
        res.status(403).json({ message: 'Your access has been suspended. Contact your workspace admin.' });
        return;
      }
      if (member.status === 'archived') {
        res.status(403).json({ message: 'This account has been archived.' });
        return;
      }
      if(Number(payload.accessVersion||0)!==Number(member.accessVersion||0)){
        res.status(401).json({message:'Login access changed. Please log in again.'});return;
      }
      if(member.passwordChangeRequired){
        if(member.accessExpiresAt&&member.accessExpiresAt<=new Date()){res.status(403).json({message:'Temporary password expired. Ask HR to reset access.'});return;}
        const path=req.originalUrl.split('?')[0];
        if(!['/api/auth/me','/api/auth/change-password','/api/auth/logout'].includes(path)){res.status(403).json({code:'PASSWORD_CHANGE_REQUIRED',message:'Change your temporary password before continuing.'});return;}
      }
      // Plan seats (no-op until ENFORCE_PLAN_LIMITS=true): when the workspace's plan
      // lapsed or was downgraded below its headcount, members past the cap are locked out.
      const seat = payload.invitedBy ? await memberHasSeat(payload.invitedBy, payload.id) : { ok: true, state: 'active' as const };
      if (!seat.ok) {
        res.status(403).json({
          code: seat.state === 'expired' ? 'SUBSCRIPTION_EXPIRED' : 'SEAT_LIMIT_REACHED',
          message: seat.state === 'expired'
            ? "Your workspace's plan has expired. Ask your workspace owner to renew it."
            : "Your workspace's plan doesn't include a seat for you right now. Ask your workspace owner to upgrade.",
        });
        return;
      }
    }

    // A workspace whose trial or plan ended: one person at a time. Billing and sign-in/out stay open so the owner can always pay.
    if (payload.accountType !== 'superadmin' && (req as any).workspaceId) {
      const url = String(req.originalUrl || '').split('?')[0];
      const open = url.startsWith('/api/billing') || url.startsWith('/api/auth');
      if (!open && !(await mayUseWorkspace((req as any).workspaceId, holderKey(payload.accountType, payload.id)))) {
        res.status(403).json(SINGLE_SESSION_BODY);
        return;
      }
    }

    next();
  } catch {
    res.status(401).json({ message: 'Invalid or expired token' });
  }
}

/** Only the workspace owner (User) can access this route */
export function requireOwner(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    if ((req as any).accountType !== 'owner') {
      res.status(403).json({ message: 'Owner access required' });
      return;
    }
    next();
  });
}

/** Only an invited team member can access this route */
export function requireMember(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    if ((req as any).accountType !== 'member') {
      res.status(403).json({ message: 'Team member access required' });
      return;
    }
    next();
  });
}

/**
 * Workspace owner OR a team member with admin-level visibility, OR a team
 * member with read access to the "team" module. Used for admin-style views
 * (e.g. Leave/WFH/Attendance "all requests" dashboards) that owners always
 * see, and that members can also see once granted Admin accessLevel (which
 * the Roles UI documents as "sees every record in the workspace") — or, as
 * a narrower alternative, explicit "team" module read permission.
 */
export function requireOwnerOrTeamAccess(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, async () => {
    const accountType = (req as any).accountType;
    if (accountType === 'owner') { next(); return; }
    if (accountType !== 'member') {
      res.status(403).json({ message: 'Owner or team access required' });
      return;
    }
    try {
      const member = await TeamMember.findById((req as any).userId)
        .select('permissions role')
        .populate('role', 'accessLevel');
      const accessLevel = (member?.role as any)?.accessLevel;
      if (accessLevel === 'Admin') { next(); return; }

      const hasTeamAccess = grants(member?.permissions, 'team', 'read');
      if (!hasTeamAccess) {
        res.status(403).json({ message: 'Owner or team access required' });
        return;
      }
      next();
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });
}

/**
 * Workspace owner OR a team member whose Role has accessLevel "Admin".
 * Stricter than requireOwnerOrTeamAccess (no "team" module permission
 * fallback) — for admin-only management actions (e.g. leave type CRUD,
 * auto-deduction audit log) that should follow the Roles UI's promise that
 * Admin accessLevel "sees every record ... regardless of who it's assigned
 * to", not just a narrower "read" grant on one module.
 */
export function requireOwnerOrAdminAccess(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, async () => {
    const accountType = (req as any).accountType;
    if (accountType === 'owner') { next(); return; }
    if (accountType !== 'member') {
      res.status(403).json({ message: 'Owner or admin access required' });
      return;
    }
    try {
      const member = await TeamMember.findById((req as any).userId)
        .select('role')
        .populate('role', 'accessLevel');
      const accessLevel = (member?.role as any)?.accessLevel;
      if (accessLevel !== 'Admin') {
        res.status(403).json({ message: 'Owner or admin access required' });
        return;
      }
      next();
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });
}

/** Only the platform-level super admin (SaaS owner) can access this route */
export function requireSuperAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    if ((req as any).accountType !== 'superadmin') {
      res.status(403).json({ message: 'Super admin access required' });
      return;
    }
    next();
  });
}

/** Workspace owner OR super admin — used for shared resources like support tickets */
export function requireOwnerOrSuperAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    const accountType = (req as any).accountType;
    if (accountType !== 'owner' && accountType !== 'superadmin') {
      res.status(403).json({ message: 'Owner or super admin access required' });
      return;
    }
    next();
  });
}


export function requireWorkspaceUser(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    const accountType = (req as any).accountType;
    if (accountType !== 'owner' && accountType !== 'member') {
      res.status(403).json({ message: 'Workspace access required' });
      return;
    }
    next();
  });
}


export function requireAnyRole(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    const accountType = (req as any).accountType;
    if (!['owner', 'member', 'superadmin'].includes(accountType)) {
      res.status(403).json({ message: 'Access required' });
      return;
    }
    next();
  });
}



export type PermissionAction = 'read' | 'write' | 'update' | 'delete';

/**
 * Gates a route behind a module + action permission.
 *
 * - Owner (accountType 'owner') and superadmin are never scoped by module
 *   permissions — they always pass. This is what gives the owner the
 *   unrestricted "sees everything" view.
 * - A team member whose Role has accessLevel "Admin" gets the same
 *   unrestricted standing as the owner, regardless of what's individually
 *   toggled in their `permissions` array — this matches
 *   requireOwnerOrAdminAccess / requireOwnerOrTeamAccess and the Roles UI's
 *   promise that Admin accessLevel "sees every record in the workspace",
 *   so a granular module toggle can't silently take that away.
 * - Any other team member is checked against their resolved `permissions`
 *   array (TeamMember.permissions — mirrors their Role's permissions, or a
 *   per-member custom override). If the module/action isn't granted, 403.
 *
 * Must run after requireAuth (needs req.userId / req.accountType set).
 * Usage: router.get('/', requireAuth, requirePermission('leads', 'read'), listLeads);
 */
/**
 * Finds the permission entry for a module, ignoring letter case — the Module
 * collection stores lowercase keys while the code asks for camelCase names
 * ("salesTargets", "fieldSales", ...). See utils/permissionKey.ts.
 */
export function modulePermission<T extends { module: string }>(permissions: T[] | undefined, module: string) {
 return permissions?.find(p => sameModuleKey(p.module, module));
}


export async function hasModulePermission(req: Request, module: string, action: PermissionAction): Promise<boolean> {
  if ((req as any).accountType !== 'member') return true;
  const member = await TeamMember.findById((req as any).userId)
    .select('permissions role')
    .populate('role', 'accessLevel')
    .lean();
  if ((member?.role as any)?.accessLevel === 'Admin') return true;
  return grants(member?.permissions, module, action);
}

export function requirePermission(module: string, action: PermissionAction) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const accountType = (req as any).accountType;

    if (accountType !== 'member') {
      next();
      return;
    }

    try {
      const member = await TeamMember.findById((req as any).userId)
        .select('permissions role')
        .populate('role', 'accessLevel')
        .lean();

      const accessLevel = (member?.role as any)?.accessLevel;
      if (accessLevel === 'Admin') {
        next();
        return;
      }

      if (!grants(member?.permissions, module, action)) {
        res.status(403).json({ message: `You don't have ${action} access to ${module}` });
        return;
      }

      next();
    } catch (err) {
      console.error('[permissions/requirePermission]', err);
      res.status(500).json({ message: 'Server error checking permissions' });
    }
  };
}

/**
 * Passes when the caller holds AT LEAST ONE of the listed module/action pairs.
 * Owner and Admin-access roles always pass (same rule as requirePermission).
 * Used where one screen is reachable from several Finance permissions
 * (e.g. an approver or an invoicing clerk both need the expense list).
 * Must run after requireAuth.
 * Usage: router.get('/', requireAuth, requireAnyPermission(['expenses', 'read'], ['expenseApprovals', 'read']), list);
 */
export function requireAnyPermission(...pairs: Array<[module: string, action: PermissionAction]>) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if ((req as any).accountType !== 'member') { next(); return; }
    try {
      const member = await TeamMember.findById((req as any).userId)
        .select('permissions role')
        .populate('role', 'accessLevel')
        .lean();
      if ((member?.role as any)?.accessLevel === 'Admin') { next(); return; }
      if (pairs.some(([module, action]) => grants(member?.permissions, module, action))) { next(); return; }
      res.status(403).json({ message: `You don't have access to this (${pairs.map(([m, a]) => `${a} ${m}`).join(' or ')})` });
    } catch (err) {
      console.error('[permissions/requireAnyPermission]', err);
      res.status(500).json({ message: 'Server error checking permissions' });
    }
  };
}

/**
 * Router-level guard that derives the action from the HTTP method:
 * GET/HEAD → read, POST → write, PUT/PATCH → update, DELETE → delete.
 * `overrides` lets a specific path pick another action (first match wins),
 * e.g. a POST that only *decides* something maps to 'update'.
 * Must run after requireAuth.
 */
export function requireModuleByMethod(module: string, overrides: Array<[RegExp, PermissionAction]> = []) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const hit = overrides.find(([re]) => re.test(req.path));
    const action: PermissionAction = hit ? hit[1]
      : req.method === 'GET' || req.method === 'HEAD' ? 'read'
      : req.method === 'DELETE' ? 'delete'
      : req.method === 'PUT' || req.method === 'PATCH' ? 'update'
      : 'write';
    void requirePermission(module, action)(req, res, next);
  };
}
