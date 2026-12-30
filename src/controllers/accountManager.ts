import { Request, Response } from 'express';
import mongoose from 'mongoose';
import AccountManager from '../models/AccountManager';
import User from '../models/User';
import { createActivityNotificationForUsers } from '../services/notificationService';
import { validateFileUpload } from '../config/fileUploads';
import {
  buildObjectKey,
  getPresignedUploadUrl,
  getPresignedDownloadUrl,
  headObject,
  deleteObject,
} from '../services/s3Service';


const PLATFORM_SEGMENT = 'platform';


export async function resolveAvatarUrl(manager: { avatarKey?: string | null }): Promise<string | null> {
  if (!manager.avatarKey) return null;
  try {
    return await getPresignedDownloadUrl({ key: manager.avatarKey });
  } catch (err) {
    console.error('[accountManager/resolveAvatarUrl]', err);
    return null;
  }
}


async function assertValidAvatarUpload(key: string): Promise<void> {
  const head = await headObject(key);
  if (!head) throw 'Photo upload not found in S3 yet — make sure the upload completed';
  const validationError = validateFileUpload('avatar', head.contentType || '', head.sizeBytes);
  if (validationError) throw validationError;
}


export async function adminRequestAvatarUploadUrl(req: Request, res: Response): Promise<void> {
  try {
    const { entityId, fileName, mimeType, sizeBytes } = req.body;
    if (!fileName || !mimeType || typeof sizeBytes !== 'number') {
      res.status(400).json({ message: 'fileName, mimeType and sizeBytes are required' });
      return;
    }

    const validationError = validateFileUpload('avatar', mimeType, sizeBytes);
    if (validationError) {
      res.status(400).json({ message: validationError });
      return;
    }

    const key = buildObjectKey({ workspaceId: PLATFORM_SEGMENT, module: 'avatar', entityId: entityId || null, fileName });
    const uploadUrl = await getPresignedUploadUrl({ key, contentType: mimeType });

    res.status(201).json({ uploadUrl, key, expiresIn: 300 });
  } catch (err) {
    console.error('[accountManager/requestAvatarUploadUrl]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Staff CRUD (SuperAdmin console) ──────────────────────────────────────────

// GET /api/superadmin/account-managers — list all, with a live "assigned
// workspaces" count per manager so the admin can see load at a glance.
export async function adminListAccountManagers(_req: Request, res: Response): Promise<void> {
  try {
    const managers = await AccountManager.find().sort({ name: 1 }).lean();
    const counts = await User.aggregate([
      { $match: { accountManagerId: { $ne: null } } },
      { $group: { _id: '$accountManagerId', count: { $sum: 1 } } },
    ]);
    const countMap: Record<string, number> = {};
    counts.forEach((c) => { countMap[String(c._id)] = c.count; });

    const withCounts = await Promise.all(managers.map(async (m) => ({
      ...m,
      avatarUrl: await resolveAvatarUrl(m),
      assignedCount: countMap[String(m._id)] || 0,
    })));
    res.json({ accountManagers: withCounts });
  } catch (err: any) {
    console.error('[accountManager/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/superadmin/account-managers
// { name, designation?, email?, phone?, photoUrl?, description, status? }
export async function adminCreateAccountManager(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { name, designation, email, phone, description, status, avatarKey } = req.body;

    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }
    if (!description || !String(description).trim()) {
      res.status(400).json({ message: 'description is required — it is shown to the workspace when this manager is assigned' });
      return;
    }
    if (status && !['active', 'inactive'].includes(status)) {
      res.status(400).json({ message: 'status must be "active" or "inactive"' });
      return;
    }

    if (avatarKey) {
      try {
        await assertValidAvatarUpload(avatarKey);
      } catch (validationError) {
        res.status(400).json({ message: String(validationError) });
        return;
      }
    }

    const manager = await AccountManager.create({
      name: String(name).trim(),
      designation: designation ? String(designation).trim() : 'Account Manager',
      email: email ? String(email).trim().toLowerCase() : undefined,
      phone: phone ? String(phone).trim() : undefined,
      avatarKey: avatarKey || null,
      description: String(description).trim(),
      status: status || 'active',
      createdBy: superAdminId,
    });

    res.status(201).json({ message: 'Account manager created', accountManager: { ...manager.toObject(), avatarUrl: await resolveAvatarUrl(manager) } });
  } catch (err: any) {
    console.error('[accountManager/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/superadmin/account-managers/:id
export async function adminUpdateAccountManager(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const { name, designation, email, phone, description, status, avatarKey } = req.body;
    if (status && !['active', 'inactive'].includes(status)) {
      res.status(400).json({ message: 'status must be "active" or "inactive"' });
      return;
    }
    if (description !== undefined && !String(description).trim()) {
      res.status(400).json({ message: 'description cannot be empty' });
      return;
    }

    const existing = await AccountManager.findById(id);
    if (!existing) { res.status(404).json({ message: 'Account manager not found' }); return; }

    const update: Record<string, any> = {};
    if (name !== undefined) update.name = String(name).trim();
    if (designation !== undefined) update.designation = String(designation).trim();
    if (email !== undefined) update.email = email ? String(email).trim().toLowerCase() : undefined;
    if (phone !== undefined) update.phone = phone ? String(phone).trim() : undefined;
    if (description !== undefined) update.description = String(description).trim();
    if (status !== undefined) update.status = status;

    // Same three-way handling as Client.logoKey / BlogAuthor.avatarKey:
    // undefined = untouched, falsy = explicit removal, a string = replacing/setting.
    if (avatarKey !== undefined && avatarKey !== existing.avatarKey) {
      if (avatarKey) {
        try {
          await assertValidAvatarUpload(avatarKey);
        } catch (validationError) {
          res.status(400).json({ message: String(validationError) });
          return;
        }
      }
      if (existing.avatarKey) {
        try { await deleteObject(existing.avatarKey); } catch (err) { console.error('[accountManager/update] old avatar cleanup failed', err); }
      }
      update.avatarKey = avatarKey || null;
    }

    const manager = await AccountManager.findByIdAndUpdate(id, update, { returnDocument: 'after' });
    if (!manager) { res.status(404).json({ message: 'Account manager not found' }); return; }
    res.json({ message: 'Account manager updated', accountManager: { ...manager.toObject(), avatarUrl: await resolveAvatarUrl(manager) } });
  } catch (err: any) {
    console.error('[accountManager/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/superadmin/account-managers/:id
export async function adminDeleteAccountManager(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const inUse = await User.countDocuments({ accountManagerId: id });
    if (inUse > 0) {
      res.status(409).json({ message: `${inUse} workspace(s) still have this manager assigned. Reassign them first.` });
      return;
    }

    const manager = await AccountManager.findByIdAndDelete(id);
    if (!manager) { res.status(404).json({ message: 'Account manager not found' }); return; }
    if (manager.avatarKey) {
      try { await deleteObject(manager.avatarKey); } catch (err) { console.error('[accountManager/delete] avatar cleanup failed', err); }
    }
    res.json({ message: 'Account manager deleted' });
  } catch (err: any) {
    console.error('[accountManager/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Assign / unassign to a workspace ─────────────────────────────────────────

// PUT /api/superadmin/workspaces/:id/account-manager  { accountManagerId: string | null }
export async function assignAccountManager(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(workspaceId)) { res.status(400).json({ message: 'Invalid workspace id' }); return; }

    const { accountManagerId } = req.body;
    const owner = await User.findById(workspaceId);
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }

    // Unassign
    if (accountManagerId === null || accountManagerId === '') {
      owner.accountManagerId = null;
      await owner.save();
      res.json({ message: 'Account manager unassigned', accountManagerId: null });
      return;
    }

    if (!mongoose.Types.ObjectId.isValid(String(accountManagerId))) {
      res.status(400).json({ message: 'Invalid accountManagerId' });
      return;
    }
    const manager = await AccountManager.findById(accountManagerId);
    if (!manager) { res.status(404).json({ message: 'Account manager not found' }); return; }

    await applyAccountManagerAssignment(owner, manager);

    res.json({ message: 'Account manager assigned', accountManager: manager });
  } catch (err: any) {
    console.error('[accountManager/assign]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Shared assignment + notify (used by the endpoint above, and by the
// registration auto-assign flow below) ────────────────────────────────────────
async function applyAccountManagerAssignment(
  owner: InstanceType<typeof User>, manager: InstanceType<typeof AccountManager>, emailCopy = owner.isVerified,
) {
  owner.accountManagerId = manager._id as unknown as mongoose.Types.ObjectId;
  await owner.save();

  // Fire the "meet your account manager" introduction — everyone in this
  // workspace (owner + team members) gets it, same reach as the popup.
  await createActivityNotificationForUsers({
    workspaceId: String(owner._id),
    title: `${manager.name} is your Account Manager`,
    message: manager.description,
    emailCopy,
    meta: { module: 'accountManager', entityId: String(manager._id), event: 'assigned' },
  });
}

// Called right after a new workspace registers — picks a random ACTIVE
// account manager and assigns it, going through the exact same assignment +
// notification path a SuperAdmin's manual assignment does. Silently does
// nothing if there are no active managers yet (e.g. a fresh install before
// any have been created) — registration must never fail because of this.
export async function autoAssignRandomAccountManager(ownerId: string): Promise<void> {
  const activeManagers = await AccountManager.find({ status: 'active' });
  if (activeManagers.length === 0) return;

  const manager = activeManagers[Math.floor(Math.random() * activeManagers.length)];
  const owner = await User.findById(ownerId);
  if (!owner) return;

  // Verification queues the introduction after the welcome email succeeds.
  await applyAccountManagerAssignment(owner, manager, false);
}