import { Request, Response } from 'express';
import Role, { ACCESS_LEVELS } from '../models/Role';
import TeamMember from '../models/TeamMember';
import { normalizePermissions } from '../config/modules';
import { keepHiddenPermissions } from '../services/payments/moduleSwitch';
import { seedDefaultRolesForWorkspace } from '../config/roles';
import { createActivityNotification } from '../services/notificationService';
import { authorityOf, FORBIDDEN_ADMIN, FORBIDDEN_SELF } from '../utils/teamAuthority';

/** Role names: text, 2-50 chars after trimming (D-14: objects / empty / huge names used to reach the database and 500). */
function roleNameError(name: unknown, required: boolean): string | null {
  if (name === undefined || name === null || name === '') return required ? 'name is required' : null;
  if (typeof name !== 'string') return 'name must be text';
  const n = name.trim();
  if (n.length < 2) return 'name must be at least 2 characters';
  if (n.length > 50) return 'name must be 50 characters or fewer';
  if (/[<>]/.test(n)) return 'name can\'t contain < or >';
  if (!/[\p{L}\p{N}]/u.test(n)) return 'name must contain a letter or number';
  return null;
}

/** Role descriptions: optional text, 300 characters at most, no markup (D-14). */
function roleDescriptionError(description: unknown): string | null {
  if (description === undefined || description === null) return null;
  if (typeof description !== 'string') return 'description must be text';
  if (description.trim().length > 300) return 'description must be 300 characters or fewer';
  if (/[<>]/.test(description)) return 'description can\'t contain < or >';
  return null;
}

// GET /api/roles
export async function listRoles(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    // First time this workspace touches roles — seed the starter set.
    await seedDefaultRolesForWorkspace(workspaceId);

    const roles = await Role.find({ workspaceId, isDeleted: { $ne: true } }).sort({ createdAt: 1 });
    res.json({ roles });
  } catch (err) {
    console.error('[roles/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/roles/:id
export async function getRole(req: Request, res: Response): Promise<void> {
  try {
    const role = await Role.findOne({ _id: req.params.id, workspaceId: (req as any).workspaceId, isDeleted: { $ne: true } });

    if (!role) {
      res.status(404).json({ message: 'Role not found' });
      return;
    }

    res.json({ role });
  } catch (err) {
    console.error('[roles/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/roles
export async function createRole(req: Request, res: Response): Promise<void> {
  try {
    const { name, description, permissions, accessLevel } = req.body ?? {};
    const workspaceId = (req as any).workspaceId;

    const nameErr = roleNameError(name, true);
    if (nameErr) { res.status(400).json({ message: nameErr, field: 'name' }); return; }

    const descErr = roleDescriptionError(description);
    if (descErr) { res.status(400).json({ message: descErr, field: 'description' }); return; }
    if (permissions !== undefined && !Array.isArray(permissions)) { res.status(400).json({ message: 'permissions must be a list', field: 'permissions' }); return; }

    if (accessLevel !== undefined && !ACCESS_LEVELS.includes(accessLevel)) {
      res.status(400).json({ message: `accessLevel must be one of: ${ACCESS_LEVELS.join(', ')}` });
      return;
    }

    // Creating an Admin-level role is handing out Admin authority (D-01).
    if (accessLevel === 'Admin' && !(await authorityOf(req)).isAdmin) {
      res.status(403).json({ message: FORBIDDEN_ADMIN });
      return;
    }

    const normalized = await normalizePermissions(permissions || []);

    const role = await Role.create({
      workspaceId,
      name: name.trim(),
      description: typeof description === 'string' ? description.trim() : '',
      permissions: normalized,
      isDefault: false,
      accessLevel: accessLevel || 'Executive',
    });

    res.status(201).json({ message: 'Role created', role });
  } catch (err: any) {
    if (err.code === 11000) {
      res.status(409).json({ message: `A role named "${req.body.name}" already exists` });
      return;
    }
    console.error('[roles/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/roles/:id
export async function updateRole(req: Request, res: Response): Promise<void> {
  try {
    const { name, description, permissions, accessLevel } = req.body ?? {};
    const workspaceId = (req as any).workspaceId;

    if (accessLevel !== undefined && !ACCESS_LEVELS.includes(accessLevel)) {
      res.status(400).json({ message: `accessLevel must be one of: ${ACCESS_LEVELS.join(', ')}` });
      return;
    }

    if (name !== undefined) { const nameErr = roleNameError(name, true); if (nameErr) { res.status(400).json({ message: nameErr, field: 'name' }); return; } }
    { const descErr = roleDescriptionError(description); if (descErr) { res.status(400).json({ message: descErr, field: 'description' }); return; } }
    if (permissions !== undefined && !Array.isArray(permissions)) { res.status(400).json({ message: 'permissions must be a list', field: 'permissions' }); return; }

    // Authority (D-01): only the owner / an Admin may make a role Admin-level, edit an Admin-level role,
    // or edit the role they themselves hold.
    const authority = await authorityOf(req);
    if (!authority.isAdmin) {
      const current: any = await Role.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } }).select('accessLevel').lean();
      if (current?.accessLevel === 'Admin' || accessLevel === 'Admin') {
        res.status(403).json({ message: FORBIDDEN_ADMIN });
        return;
      }
      if (authority.selfMemberId) {
        const mine: any = await TeamMember.findOne({ _id: authority.selfMemberId, invitedBy: workspaceId }).select('role').lean();
        if (mine && String(mine.role) === String(req.params.id)) {
          res.status(403).json({ message: FORBIDDEN_SELF });
          return;
        }
      }
    }

    const update: any = {};
    if (name !== undefined)        update.name = String(name).trim();
    if (description !== undefined) update.description = description === null ? '' : String(description).trim();
    if (permissions !== undefined) {
      const before: any = await Role.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } }).select('permissions').lean();
      update.permissions = await keepHiddenPermissions(await normalizePermissions(permissions), before?.permissions, workspaceId);
    }
    if (accessLevel !== undefined) update.accessLevel = accessLevel;

    const role = await Role.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      update,
      { returnDocument: 'after', runValidators: true },
    );

    if (!role) {
      res.status(404).json({ message: 'Role not found' });
      return;
    }

    // TeamMember.permissions is a resolved snapshot, not a live reference to the
    // Role — members with accessType 'role' need it re-pushed whenever the role's
    // permission template changes, or their access silently goes stale.
    if (update.permissions !== undefined) {
      const affectedMembers = await TeamMember.find({
        invitedBy: workspaceId,
        role: role._id,
        accessType: 'role',
        isDeleted: { $ne: true },
      }).select('_id');

      if (affectedMembers.length > 0) {
        await TeamMember.updateMany(
          { _id: { $in: affectedMembers.map((m) => m._id) } },
          { $set: { permissions: role.permissions } },
        );

        await createActivityNotification({
          workspaceId: String(workspaceId),
          actorId: String((req as any).userId),
          baseRecipientIds: affectedMembers.map((m) => String(m._id)),
          event: 'role-changed',
          title: 'Your permissions changed',
          message: `The "${role.name}" role's permissions were updated by your workspace admin`,
          link: `/dashboard/team`,
        });
      }
    }

    res.json({ message: 'Role updated', role });
  } catch (err: any) {
    if (err.code === 11000) {
      res.status(409).json({ message: `A role named "${req.body.name}" already exists` });
      return;
    }
    console.error('[roles/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/roles/:id
export async function deleteRole(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    const inUse = await TeamMember.exists({ invitedBy: workspaceId, role: req.params.id, isDeleted: { $ne: true } });
    if (inUse) {
      res.status(409).json({ message: 'This role is assigned to one or more team members. Reassign them before deleting it.' });
      return;
    }

    const role = await Role.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );

    if (!role) {
      res.status(404).json({ message: 'Role not found' });
      return;
    }

    res.json({ message: 'Role deleted' });
  } catch (err) {
    console.error('[roles/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
