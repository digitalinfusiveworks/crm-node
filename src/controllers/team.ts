import { Request, Response } from 'express';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import Role from '../models/Role';
import { normalizePermissions } from '../config/modules';
import { keepHiddenPermissions } from '../services/payments/moduleSwitch';
import { createBalancesForNewMember } from './leave';
import { ensureBalancesForMember } from '../services/leaveBalanceService';
import { createActivityNotification } from '../services/notificationService';
import { assertSeatAvailable, SeatLimitError } from '../services/entitlementService';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { checkName, checkEmail, checkPassword } from '../utils/registrationValidation';
import { issueEmployeeAccess, validateAccessInput } from '../services/employeeAccess';
import { authorityOf, isAdminRole, FORBIDDEN_ADMIN, FORBIDDEN_SELF } from '../utils/teamAuthority';

// POST /api/team/invite
export async function inviteMember(req: Request, res: Response): Promise<void> {
  try {
    const body: any = req.body && typeof req.body === 'object' ? req.body : {};
    const { role, accessType, credentialType, tempPassword, permissions, reportingManager, reportingManagerModel } = body;
    const workspaceId = (req as any).workspaceId;

    if (!body.name || !body.email || !role || !accessType) {
      res.status(400).json({ message: 'name, email, role and accessType are required' });
      return;
    }

    // Same name / email rules as sign-up, so the team screen cannot store what registration would refuse (D-08).
    const nameCheck = checkName(body.name);
    if (nameCheck.error !== undefined) { res.status(400).json({ message: nameCheck.error, field: 'name' }); return; }
    const emailCheck = checkEmail(body.email);
    if (emailCheck.error !== undefined) { res.status(400).json({ message: emailCheck.error, field: 'email' }); return; }
    const name = nameCheck.value;
    const email = emailCheck.value;

    if (typeof role !== 'string' || !mongoose.isValidObjectId(role)) {
      res.status(400).json({ message: 'role must be a valid role id', field: 'role' });
      return;
    }
    if (!['role', 'custom'].includes(accessType)) {
      res.status(400).json({ message: 'accessType must be "role" or "custom"' });
      return;
    }
    if (permissions !== undefined && !Array.isArray(permissions)) {
      res.status(400).json({ message: 'permissions must be a list', field: 'permissions' });
      return;
    }
    if (reportingManager && (typeof reportingManager !== 'string' || !mongoose.isValidObjectId(reportingManager))) {
      res.status(400).json({ message: 'reportingManager must be a valid id', field: 'reportingManager' });
      return;
    }
    const credType = credentialType || 'link';
    if (!['link', 'password'].includes(credType)) {
      res.status(400).json({ message: 'credentialType must be "link" or "password"', field: 'credentialType' });
      return;
    }
    // Temp-password strength, and (for setup links) that email delivery is configured, are checked BEFORE the
    // member is created, so a bad request never leaves a half-made account behind (D-02, D-25).
    try { validateAccessInput({ credentialType: credType, tempPassword }); }
    catch (e: any) { res.status(e.status || 400).json({ message: e.message, field: credType === 'password' ? 'tempPassword' : undefined }); return; }

    // One login per email across the whole product (D-05): an owner's email, or a member of another
    // workspace, cannot also be invited here — login resolves by email and would pick one of them arbitrarily.
    const [ownerWithEmail, memberElsewhere] = await Promise.all([
      User.exists({ email }),
      TeamMember.exists({ email, invitedBy: { $ne: workspaceId }, isDeleted: { $ne: true } }),
    ]);
    if (ownerWithEmail || memberElsewhere) {
      res.status(409).json({ message: 'This email already has an account. Use a different email address.', field: 'email' });
      return;
    }

    try {
      await assertSeatAvailable(workspaceId);
    } catch (err) {
      if (err instanceof SeatLimitError) { res.status(403).json({ code: err.code, message: err.message, ...err.details }); return; }
      throw err;
    }

    const roleDoc = await Role.findOne({ _id: role, workspaceId, isDeleted: { $ne: true } });
    if (!roleDoc) {
      res.status(400).json({ message: 'role not found in your workspace' });
      return;
    }

    // Only the owner / an Admin may hand out Admin-level access (D-01).
    if (roleDoc.accessLevel === 'Admin' && !(await authorityOf(req)).isAdmin) {
      res.status(403).json({ message: FORBIDDEN_ADMIN });
      return;
    }

    // Validate reportingManager
    if (reportingManager) {
      if (!reportingManagerModel || !['User', 'TeamMember'].includes(reportingManagerModel)) {
        res.status(400).json({ message: 'reportingManagerModel must be "User" or "TeamMember" when reportingManager is set' });
        return;
      }
      if (reportingManagerModel === 'User') {
        // Must be the workspace owner themselves
        if (reportingManager !== String(workspaceId)) {
          res.status(400).json({ message: 'reportingManager User must be the workspace owner' });
          return;
        }
      } else {
        const managerExists = await TeamMember.exists({ _id: reportingManager, invitedBy: workspaceId, isDeleted: { $ne: true } });
        if (!managerExists) {
          res.status(400).json({ message: 'reportingManager not found in your team' });
          return;
        }
      }
    }

    // 'role' access type mirrors the role's permission template as-is;
    // 'custom' uses the caller-supplied permissions (e.g. the role's template, edited by the inviter)
    const resolvedPermissions = accessType === 'role'
      ? await normalizePermissions(roleDoc.permissions as any)
      : await normalizePermissions(permissions || []);

    const member = await TeamMember.create({
      invitedBy:             workspaceId,
      name,
      email,
      role:                  roleDoc._id,
      accessType,
      permissions:           resolvedPermissions,
      // Credentials are issued below by issueEmployeeAccess (hashed password / emailed single-use setup link).
      credentialType:        'link',
      status:                'pending',
      reportingManager:      reportingManager || null,
      reportingManagerModel: reportingManager ? reportingManagerModel : null,
    });

    // Auto-create leave balance records for all active leave types in this workspace
    const year = new Date().getFullYear();
    await createBalancesForNewMember(String(workspaceId), String(member._id), year);

    // Actually deliver the invite (D-02): an emailed single-use setup link, or a hashed temporary password the
    // member must change at first login (D-03, D-09). The same service the Employee flow uses.
    let access: any;
    try {
      access = await issueEmployeeAccess(member, { credentialType: credType, tempPassword }, (req as any).userId);
    } catch (e: any) {
      await TeamMember.deleteOne({ _id: member._id });
      res.status(e.status || 500).json({ message: e.message || 'Could not set up login access' });
      return;
    }

    res.status(201).json({
      message: access?.failed ? 'Member added, but the invite email could not be sent. Use Resend setup link.' : 'Team member invited',
      member,
      access,
    });
  } catch (err: any) {
    if (err.code === 11000) {
      res.status(409).json({ message: 'This email is already in your team' });
      return;
    }
    console.error('[team/invite]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/team
export async function listMembers(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const [owner, members] = await Promise.all([
      User.findById(workspaceId).select('name email jobTitle'),
      TeamMember
        .find({ invitedBy: workspaceId, isDeleted: { $ne: true } })
        .select('-tempPassword')
        .populate('role', 'name description')
        .populate({ path: 'reportingManager', select: 'name email role', populate: { path: 'role', select: 'name', strictPopulate: false } })
        .sort({ createdAt: -1 }),
    ]);

    res.json({ owner, members });
  } catch (err) {
    console.error('[team/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/team/:id
export async function updateMember(req: Request, res: Response): Promise<void> {
  try {
    const { name, role, accessType, permissions, credentialType, tempPassword, reportingManager, reportingManagerModel } = req.body ?? {};
    const workspaceId = (req as any).workspaceId;

    const existing = await TeamMember.findOne({ _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!existing) {
      res.status(404).json({ message: 'Team member not found' });
      return;
    }

    // Authority (D-01): non-admins cannot edit themselves, edit an Admin-level member, or hand out Admin access.
    const authority = await authorityOf(req);
    if (!authority.isAdmin) {
      if (authority.selfMemberId && String(existing._id) === authority.selfMemberId) {
        res.status(403).json({ message: FORBIDDEN_SELF });
        return;
      }
      if (await isAdminRole(existing.role, workspaceId)) {
        res.status(403).json({ message: FORBIDDEN_ADMIN });
        return;
      }
    }

    if(existing.accessIssuedAt && (tempPassword || (credentialType && credentialType!==existing.credentialType))){res.status(409).json({message:'Manage this employee’s credentials from Employee Profile > Manage login access.'});return;}
    const update: any = {};
    if (name !== undefined) {
      const n = checkName(name);
      if (n.error !== undefined) { res.status(400).json({ message: n.error, field: 'name' }); return; }
      update.name = n.value;
    }
    if (role !== undefined && role !== null && (typeof role !== 'string' || !mongoose.isValidObjectId(role))) { res.status(400).json({ message: 'role must be a valid role id', field: 'role' }); return; }
    if (reportingManager && (typeof reportingManager !== 'string' || !mongoose.isValidObjectId(reportingManager))) { res.status(400).json({ message: 'reportingManager must be a valid id', field: 'reportingManager' }); return; }
    if (permissions !== undefined && !Array.isArray(permissions)) { res.status(400).json({ message: 'permissions must be a list', field: 'permissions' }); return; }
    if (credentialType) update.credentialType = credentialType;
    if (tempPassword) {
      const pw = checkPassword(tempPassword, 'tempPassword', 'Temporary password');
      if (pw.error !== undefined) { res.status(400).json({ message: pw.error, field: 'tempPassword' }); return; }
      update.tempPassword = await bcrypt.hash(pw.value, 10); // findOneAndUpdate skips the pre('save') hash (D-03)
      update.firstLogin = true;
      update.passwordChangeRequired = true;
    }

    if (accessType && !['role', 'custom'].includes(accessType)) {
      res.status(400).json({ message: 'accessType must be "role" or "custom"' });
      return;
    }

    // Resolve the target role (only re-validated/looked-up if the caller is changing it)
    let roleDoc: any = null;
    if (role) {
      roleDoc = await Role.findOne({ _id: role, workspaceId, isDeleted: { $ne: true } });
      if (!roleDoc) {
        res.status(400).json({ message: 'role not found in your workspace' });
        return;
      }
      if (roleDoc.accessLevel === 'Admin' && !authority.isAdmin) {
        res.status(403).json({ message: FORBIDDEN_ADMIN });
        return;
      }
      update.role = roleDoc._id;
    }

    // Recompute permissions if the role, accessType, or permissions changed
    const effectiveAccessType = accessType || existing.accessType;
    if (role || accessType || permissions) {
      if (effectiveAccessType === 'role') {
        if (!roleDoc) {
          roleDoc = await Role.findOne({ _id: existing.role, workspaceId, isDeleted: { $ne: true } });
        }
        update.permissions = await normalizePermissions((roleDoc?.permissions as any) || []);
      } else {
        update.permissions = await keepHiddenPermissions(await normalizePermissions(permissions || existing.permissions), existing.permissions as any, workspaceId);
      }
      update.accessType = effectiveAccessType;
    }

    if (reportingManager !== undefined) {
      if (reportingManager === null) {
        // Explicitly clearing the manager
        update.reportingManager      = null;
        update.reportingManagerModel = null;
      } else {
        if (!reportingManagerModel || !['User', 'TeamMember'].includes(reportingManagerModel)) {
          res.status(400).json({ message: 'reportingManagerModel must be "User" or "TeamMember" when reportingManager is set' });
          return;
        }
        if (reportingManagerModel === 'User') {
          if (reportingManager !== String(workspaceId)) {
            res.status(400).json({ message: 'reportingManager User must be the workspace owner' });
            return;
          }
        } else {
          const managerExists = await TeamMember.exists({ _id: reportingManager, invitedBy: workspaceId, isDeleted: { $ne: true } });
          if (!managerExists) {
            res.status(400).json({ message: 'reportingManager not found in your team' });
            return;
          }
        }
        // Nobody reports to themselves, and reporting lines can't loop (A → B → A) (D-15).
        if (reportingManagerModel === 'TeamMember') {
          let cursor: any = reportingManager;
          for (let hops = 0; cursor && hops < 50; hops++) {
            if (String(cursor) === String(existing._id)) {
              res.status(400).json({ message: 'A person cannot report to themselves or to someone who reports to them', field: 'reportingManager' });
              return;
            }
            const up: any = await TeamMember.findOne({ _id: cursor, invitedBy: workspaceId }).select('reportingManager reportingManagerModel').lean();
            cursor = up && up.reportingManagerModel === 'TeamMember' ? up.reportingManager : null;
          }
        }
        update.reportingManager      = reportingManager;
        update.reportingManagerModel = reportingManagerModel;
      }
    }

    const member = await TeamMember.findOneAndUpdate(
      { _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } },
      update,
      { returnDocument: 'after' },
    ).select('-tempPassword').populate('role', 'name description');

    if (!member) {
      res.status(404).json({ message: 'Team member not found' });
      return;
    }

    const accessChanged = !!(role || accessType || permissions);
    const managerChanged = reportingManager !== undefined;
    if (accessChanged || managerChanged) {
      await createActivityNotification({
        workspaceId: String(workspaceId),
        actorId: String((req as any).userId),
        baseRecipientIds: [String(member._id)],
        event: accessChanged ? 'role-changed' : 'manager-changed',
        title: accessChanged ? 'Your role or permissions changed' : 'Your reporting manager changed',
        message: accessChanged
          ? 'Your role or permissions were updated by your workspace admin'
          : 'Your reporting manager was updated',
        link: `/dashboard/team/invite?openId=${member._id}`,
      });
    }

    res.json({ message: 'Team member updated', member });
  } catch (err) {
    console.error('[team/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PATCH /api/team/:id/suspend — temporarily revoke access (active -> suspended)
export async function suspendMember(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const existing = await TeamMember.findOne({ _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!existing) {
      res.status(404).json({ message: 'Team member not found' });
      return;
    }
    {
      const a = await authorityOf(req);
      if (!a.isAdmin && (String(existing._id) === a.selfMemberId || await isAdminRole(existing.role, workspaceId))) {
        res.status(403).json({ message: a.selfMemberId && String(existing._id) === a.selfMemberId ? FORBIDDEN_SELF : FORBIDDEN_ADMIN });
        return;
      }
    }
    if (existing.status !== 'active') {
      res.status(400).json({ message: `Cannot suspend a member with status "${existing.status}". Only active members can be suspended.` });
      return;
    }

    const member = await TeamMember.findByIdAndUpdate(
      existing._id,
      { $set: { status: 'suspended', suspendedAt: new Date() } },
      { returnDocument: 'after' }
    ).select('-tempPassword').populate('role', 'name description');

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String((req as any).userId),
      baseRecipientIds: [String(existing._id)],
      event: 'access-suspended',
      title: 'Your access was suspended',
      message: 'Your workspace admin has temporarily suspended your access',
      link: `/dashboard/team/invite?openId=${existing._id}`,
    });

    res.json({ message: 'Access suspended', member });
  } catch (err) {
    console.error('[team/suspend]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PATCH /api/team/:id/activate — restore access (suspended -> active, or archived -> active)
export async function activateMember(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const existing = await TeamMember.findOne({ _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!existing) {
      res.status(404).json({ message: 'Team member not found' });
      return;
    }
    if (!['suspended', 'archived'].includes(existing.status)) {
      res.status(400).json({ message: `Cannot activate a member with status "${existing.status}".` });
      return;
    }
    try {
      await assertSeatAvailable(workspaceId);
    } catch (err) {
      if (err instanceof SeatLimitError) { res.status(403).json({ code: err.code, message: err.message, ...err.details }); return; }
      throw err;
    }

    const member = await TeamMember.findByIdAndUpdate(
      existing._id,
      { $set: { status: 'active', suspendedAt: null, archivedAt: null } },
      { returnDocument: 'after' }
    ).select('-tempPassword').populate('role', 'name description');

    // A suspended/archived member may have missed leave types added meanwhile.
    await ensureBalancesForMember(String(workspaceId), String(existing._id))
      .catch((err) => console.error('[team/reactivate] ensure leave balances failed:', err));

    const wasArchived = existing.status === 'archived';
    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String((req as any).userId),
      baseRecipientIds: [String(existing._id)],
      event: wasArchived ? 'access-restored' : 'access-activated',
      title: wasArchived ? 'Your account was restored' : 'Your access was restored',
      message: wasArchived
        ? 'Your workspace admin has restored your archived account'
        : 'Your workspace admin has reactivated your access',
      link: `/dashboard/team/invite?openId=${existing._id}`,
    });

    res.json({ message: wasArchived ? 'Member restored' : 'Access activated', member });
  } catch (err) {
    console.error('[team/activate]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PATCH /api/team/:id/archive — mark employee as departed, retaining historical records
export async function archiveMember(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const existing = await TeamMember.findOne({ _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!existing) {
      res.status(404).json({ message: 'Team member not found' });
      return;
    }
    {
      const a = await authorityOf(req);
      if (!a.isAdmin && (String(existing._id) === a.selfMemberId || await isAdminRole(existing.role, workspaceId))) {
        res.status(403).json({ message: a.selfMemberId && String(existing._id) === a.selfMemberId ? FORBIDDEN_SELF : FORBIDDEN_ADMIN });
        return;
      }
    }
    if (!['active', 'suspended'].includes(existing.status)) {
      res.status(400).json({ message: `Cannot archive a member with status "${existing.status}".` });
      return;
    }

    const member = await TeamMember.findByIdAndUpdate(
      existing._id,
      { $set: { status: 'archived', archivedAt: new Date(), suspendedAt: null } },
      { returnDocument: 'after' }
    ).select('-tempPassword').populate('role', 'name description');

    res.json({ message: 'Member archived', member });
  } catch (err) {
    console.error('[team/archive]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/team/:id — permanent, controlled deletion (owner only, archived members only)
export async function removeMember(req: Request, res: Response): Promise<void> {
  try {
    const existing = await TeamMember.findOne({
      _id: req.params.id,
      invitedBy: (req as any).workspaceId,
      isDeleted: { $ne: true },
    });

    if (!existing) {
      res.status(404).json({ message: 'Team member not found' });
      return;
    }

    // Guard rail: an active/suspended employee must be archived first. This
    // keeps permanent deletion of a real employee a deliberate, two-step
    // action. A 'pending' invite never had access to begin with, so it can
    // be cancelled (deleted) directly without going through archive.
    if (!['archived', 'pending'].includes(existing.status)) {
      res.status(400).json({
        message: 'Only archived members (or pending invites) can be permanently deleted. Archive this member first.',
      });
      return;
    }

    const member = await TeamMember.findByIdAndUpdate(
      existing._id,
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );

    if (!member) {
      res.status(404).json({ message: 'Team member not found' });
      return;
    }

    res.json({ message: 'Team member permanently deleted' });
  } catch (err) {
    console.error('[team/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
