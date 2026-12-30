import { Request, Response } from 'express';
import TeamMember, { EMPLOYMENT_TYPES } from '../models/TeamMember';
import Department from '../models/Department';
import Role from '../models/Role';
import EmployeeTeam from '../models/EmployeeTeam';
import { isValidObjectId } from 'mongoose';
import Designation from '../models/Designation';
import Location from '../models/Location';
import EmployeeAuditLog from '../models/EmployeeAuditLog';
import User from '../models/User';
import Onboarding from '../models/Onboarding';
import IdentityDocument from '../models/IdentityDocument';
import { getReportingSubtreeIds } from '../utils/recordVisibility';
import { shapeDocument } from './onboarding';
import { grants } from '../utils/permissionKey';

// ─── Shared helpers ─────────────────────────────────────────────────────────

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  const accountType = (req as any).accountType;
  const workspaceId = (req as any).workspaceId ?? (req as any).userId;
  return {
    id: (req as any).userId ?? workspaceId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
  };
}

async function resolveActorName(actorId?: any, actorModel?: string): Promise<string> {
  if (!actorId) return 'Someone';
  if (actorModel === 'TeamMember') {
    const m = await TeamMember.findById(actorId).select('name').lean();
    return m?.name || 'Someone';
  }
  const u = await User.findById(actorId).select('name').lean();
  return u?.name || 'Someone';
}

/** Resolved role.accessLevel for the requesting member, or null for owner/superadmin (unrestricted). */
async function resolveAccessLevel(req: Request): Promise<'Admin' | 'Manager' | 'Executive' | null> {
  if ((req as any).accountType !== 'member') return null; // owner/superadmin — unrestricted
  const member = await TeamMember.findById((req as any).userId).select('role').populate('role', 'accessLevel').lean();
  return (member?.role as any)?.accessLevel ?? 'Executive';
}

/** EMP-000123 — next sequential code for the workspace, zero-padded to 6 digits. */
async function generateEmployeeCode(workspaceId: string): Promise<string> {
  const count = await TeamMember.countDocuments({ invitedBy: workspaceId });
  let n = count + 1;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = `EMP-${String(n).padStart(6, '0')}`;
    const clash = await TeamMember.exists({ invitedBy: workspaceId, employeeCode: code, isDeleted: { $ne: true } });
    if (!clash) return code;
    n += 1; // extremely unlikely (backfilled/deleted-and-recreated codes) — just skip forward
  }
  return `EMP-${String(n).padStart(6, '0')}-${Date.now().toString(36).slice(-4)}`;
}

// Custom Employee IDs: 2–30 chars, letters/digits plus . _ / - (no spaces), starting with a letter or digit.
const EMPLOYEE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{1,29}$/;
const escapeRegexText = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Sets a hand-typed Employee ID on `employee` (NOT saved). Only the owner or an
 * Admin-access member may change it (`canEdit`); everyone else gets 403 if they
 * try to change it. Unchanged values are a no-op so a normal "Edit organization"
 * save never needs special rights. Uniqueness is case-insensitive per workspace.
 * Returns the audit entry to write, or an error with its HTTP status.
 */
async function applyEmployeeCode(
  employee: any,
  raw: unknown,
  workspaceId: any,
  canEdit: boolean,
): Promise<{ error?: string; status?: number; auditEntry?: any }> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'string') return { error: 'Employee ID must be text', status: 400 };
  const code = raw.trim();
  if (code === (employee.employeeCode || '')) return {}; // unchanged
  if (!canEdit) return { error: 'Only the owner or an Admin can change an Employee ID', status: 403 };
  if (!code) return { error: 'Employee ID cannot be empty', status: 400 };
  if (!EMPLOYEE_CODE_RE.test(code)) {
    return { error: 'Employee ID must be 2–30 characters: letters, numbers and . _ / - only (no spaces)', status: 400 };
  }
  const clash = await TeamMember.exists({
    invitedBy: workspaceId,
    _id: { $ne: employee._id },
    isDeleted: { $ne: true },
    employeeCode: new RegExp(`^${escapeRegexText(code)}$`, 'i'),
  });
  if (clash) return { error: `Employee ID ${code} is already used by another employee`, status: 409 };
  const auditEntry = { field: 'employeeCode', beforeValue: employee.employeeCode || null, afterValue: code };
  employee.employeeCode = code;
  return { auditEntry };
}

/** Attaches populated department/designation/location names + resolved manager label to a lean TeamMember. */
async function enrichEmployee(emp: any) {
  let managerLabel: string | null = null;
  if (emp.reportingManager) {
    if (emp.reportingManagerModel === 'User') {
      const owner = await User.findById(emp.reportingManager).select('name').lean();
      managerLabel = owner?.name || null;
    } else {
      const mgr = await TeamMember.findById(emp.reportingManager).select('name').lean();
      managerLabel = mgr?.name || null;
    }
  }
  return {
    ...emp,
    managerName: managerLabel,
  };
}

/**
 * Resolves { verifiedBy, verifiedByModel } pairs scattered across an
 * onboarding record's fieldVerifications/documents/reviewedBy into human
 * names, so the Employee Directory profile can show "Verified by X"
 * without the client needing its own User/TeamMember lookups.
 */
async function attachVerifierNames(onboarding: any, documents: any[]) {
  const pairs = new Map<string, { id: any; model: string }>();
  const collect = (id: any, model: any) => { if (id && model) pairs.set(`${model}:${id}`, { id, model }); };
  (onboarding?.fieldVerifications || []).forEach((f: any) => collect(f.verifiedBy, f.verifiedByModel));
  documents.forEach((d: any) => collect(d.verifiedBy, d.verifiedByModel));
  collect(onboarding?.reviewedBy, onboarding?.reviewedByModel);

  const userIds = [...pairs.values()].filter((p) => p.model === 'User').map((p) => p.id);
  const memberIds = [...pairs.values()].filter((p) => p.model === 'TeamMember').map((p) => p.id);
  const [users, members] = await Promise.all([
    userIds.length ? User.find({ _id: { $in: userIds } }).select('name').lean() : [],
    memberIds.length ? TeamMember.find({ _id: { $in: memberIds } }).select('name').lean() : [],
  ]);
  const nameMap = new Map<string, string>();
  users.forEach((u: any) => nameMap.set(`User:${u._id}`, u.name));
  members.forEach((m: any) => nameMap.set(`TeamMember:${m._id}`, m.name));
  const nameFor = (id: any, model: any) => (id && model ? nameMap.get(`${model}:${id}`) || null : null);

  if (onboarding) {
    onboarding.fieldVerifications = (onboarding.fieldVerifications || []).map((f: any) => ({
      ...f, verifiedByName: nameFor(f.verifiedBy, f.verifiedByModel),
    }));
    onboarding.reviewedByName = nameFor(onboarding.reviewedBy, onboarding.reviewedByModel);
  }
  return documents.map((d: any) => ({ ...d, verifiedByName: nameFor(d.verifiedBy, d.verifiedByModel) }));
}

// ─── LIST / SEARCH / FILTER (Employee Directory) ───────────────────────────
// GET /api/employees?q=&team=&department=&designation=&location=&employmentType=&status=&role=&reportingManager=&joiningFrom=&joiningTo=&page=&limit=
export async function listEmployees(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const {
      q, department, designation, location, employmentType, status, role,
      reportingManager, joiningFrom, joiningTo, onboardingStatus, team, activeOnly, page = '1', limit = '25',
    } = req.query;

    // Only people who were added as employees - other CRM users (vendors, partners ...) aren't listed.
    const filter: Record<string, any> = { invitedBy: workspaceId, isDeleted: { $ne: true }, isEmployee: true };

    if (department)    filter.department = String(department);
    if (designation)   filter.designation = String(designation);
    if (location)      filter.location = String(location);
    if (role)          filter.role = String(role);
    if (reportingManager) filter.reportingManager = String(reportingManager);
    if (onboardingStatus) filter.onboardingStatus = onboardingStatus === 'NOT_STARTED' ? null : String(onboardingStatus);
    if (employmentType) {
      if (!EMPLOYMENT_TYPES.includes(String(employmentType) as any)) {
        res.status(400).json({ message: `employmentType must be one of: ${EMPLOYMENT_TYPES.join(', ')}` });
        return;
      }
      filter.employmentType = String(employmentType);
    }
    if (status) {
      if (!['pending', 'active', 'suspended', 'archived'].includes(String(status))) {
        res.status(400).json({ message: 'status must be one of: pending, active, suspended, archived' });
        return;
      }
      filter.status = String(status);
    } else if (activeOnly === 'true' || activeOnly === '1') {
      // Pickers (add to team, etc.) never offer suspended or archived people.
      filter.status = { $nin: ['suspended', 'archived'] };
    }
    if (joiningFrom || joiningTo) {
      filter.joiningDate = {};
      if (joiningFrom) filter.joiningDate.$gte = new Date(String(joiningFrom));
      if (joiningTo)   filter.joiningDate.$lte = new Date(String(joiningTo));
    }
    if (team) {
      // Restrict to one team's members. Combined (AND) with the visibility
      // tiering below, so it can never widen what the caller may see.
      const t = isValidObjectId(String(team))
        ? await EmployeeTeam.findOne({ _id: String(team), workspaceId, isDeleted: { $ne: true } }).select('members').lean()
        : null;
      filter.$and = [{ _id: { $in: t?.members ?? [] } }];
    }
    if (q) {
      const qStr = String(q);
      filter.$or = [
        { name:  new RegExp(qStr, 'i') },
        { email: new RegExp(qStr, 'i') },
        { employeeCode: new RegExp(qStr, 'i') },
      ];
    }

    // ─── Visibility tiering ───────────────────────────────────────────────
    // Owner / superadmin / Admin-accessLevel members: full workspace.
    // Manager-accessLevel members: self + their reporting subtree only.
    // Executive-accessLevel members: self only.
    const accessLevel = await resolveAccessLevel(req);
    if (accessLevel === 'Manager') {
      const visibleIds = await getReportingSubtreeIds(String((req as any).userId), String(workspaceId));
      filter._id = { $in: visibleIds };
    } else if (accessLevel === 'Executive') {
      filter._id = (req as any).userId;
    }
    // accessLevel === 'Admin' or null (owner/superadmin) → no extra restriction

    const pageNum  = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(String(limit), 10) || 25));

    const [total, employees] = await Promise.all([
      TeamMember.countDocuments(filter),
      TeamMember.find(filter)
        .select('-tempPassword -permissions')
        .populate('role', 'name accessLevel')
        .populate('department', 'name')
        .populate('designation', 'name')
        .populate('location', 'name')
        .populate({ path: 'reportingManager', select: 'name email', strictPopulate: false })
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
    ]);

    // Teams each listed employee belongs to (one query for the whole page).
    const pageIds = new Set(employees.map((e: any) => String(e._id)));
    const teamsByMember = new Map<string, { _id: any; name: string }[]>();
    if (pageIds.size > 0) {
      const teamDocs = await EmployeeTeam.find({ workspaceId, isDeleted: { $ne: true }, members: { $in: [...pageIds] } })
        .select('name members').collation({ locale: 'en' }).sort({ name: 1 }).lean();
      for (const t of teamDocs) {
        for (const m of t.members || []) {
          const key = String(m);
          if (!pageIds.has(key)) continue;
          if (!teamsByMember.has(key)) teamsByMember.set(key, []);
          teamsByMember.get(key)!.push({ _id: t._id, name: t.name });
        }
      }
    }
    res.json({
      total, page: pageNum, limit: limitNum,
      // reportingManager is already populated above ({_id, name, email}) —
      // just flatten it to managerName here so the Directory table can
      // render it directly, same shape as getEmployeeProfile/updateEmployeeOrg.
      employees: employees.map((e: any) => ({ ...e, managerName: e.reportingManager?.name || null, teams: teamsByMember.get(String(e._id)) || [] })),
    });
  } catch (err) {
    console.error('[employees/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── GET SINGLE PROFILE ─────────────────────────────────────────────────────
// GET /api/employees/:id
export async function getEmployeeProfile(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const isSelf = String(req.params.id) === String((req as any).userId);

    // Self-view always passes (spec: "View own profile" = Yes for every
    // role). Viewing someone ELSE's profile requires `employees` read
    // permission, then is restricted the same way the list is: Manager sees
    // their reporting subtree, Executive sees only themselves (so an
    // Executive can never reach this branch for anyone but themselves).
    if (!isSelf) {
      const accountType = (req as any).accountType;
      if (accountType === 'member') {
        const member = await TeamMember.findById((req as any).userId).select('permissions role').populate('role', 'accessLevel').lean();
        const accessLevel = (member?.role as any)?.accessLevel;
        const hasReadPermission = grants(member?.permissions, 'employees', 'read');
        if (accessLevel !== 'Admin' && !hasReadPermission) {
          res.status(403).json({ message: "You don't have permission to view this profile" });
          return;
        }
        if (accessLevel === 'Executive') {
          res.status(403).json({ message: "You don't have permission to view this profile" });
          return;
        }
        if (accessLevel === 'Manager') {
          const visibleIds = await getReportingSubtreeIds(String((req as any).userId), String(workspaceId));
          if (!visibleIds.includes(String(req.params.id))) {
            res.status(403).json({ message: "You don't have permission to view this profile" });
            return;
          }
        }
      }
      // owner/superadmin — unrestricted
    }

    const employee = await TeamMember.findOne({ _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } })
      .select('-tempPassword -permissions')
      .populate('role', 'name accessLevel')
      .populate('department', 'name description')
      .populate('designation', 'name description')
      .populate('location', 'name description')
      .populate({ path: 'reportingManager', select: 'name email', strictPopulate: false })
      .lean();

    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }

    const directReports = await TeamMember.find({
      invitedBy: workspaceId,
      isDeleted: { $ne: true },
      reportingManagerModel: 'TeamMember',
      reportingManager: employee._id,
    }).select('name email status').populate('designation', 'name').lean();

    // Onboarding + identity documents — so the directory profile can show
    // everything that was filled in and verified during onboarding, plus
    // who verified it, without a separate trip to the review screen.
    const [onboarding, rawDocuments] = await Promise.all([
      Onboarding.findOne({ workspaceId, employeeId: employee._id }).lean(),
      IdentityDocument.find({ workspaceId, employeeId: employee._id }).lean(),
    ]);
    const documents = await attachVerifierNames(onboarding, rawDocuments.map(shapeDocument));

    res.json({ employee: await enrichEmployee(employee), directReports, onboarding, documents });
  } catch (err) {
    console.error('[employees/getProfile]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/**
 * Applies department / designation / location / employment type / joining date /
 * reporting manager from `body` onto `employee` (NOT saved), validating each
 * against the workspace. Shared by "Edit organization" and "Add as employee" so
 * both enforce exactly the same rules. Returns the audit entries to write, or an error.
 */
async function applyOrgFields(
  employee: any,
  body: any,
  workspaceId: any,
): Promise<{ error?: string; auditEntries: any[] }> {
  const {
    department, designation, location, employmentType, joiningDate,
    reportingManager, reportingManagerModel,
  } = body || {};
  const auditEntries: any[] = [];

  if (employmentType && !EMPLOYMENT_TYPES.includes(employmentType)) {
    return { error: `employmentType must be one of: ${EMPLOYMENT_TYPES.join(', ')}`, auditEntries };
  }

  // department
  if (department !== undefined && String(department || '') !== String(employee.department || '')) {
    const [beforeDoc, afterDoc] = await Promise.all([
      employee.department ? Department.findById(employee.department).select('name').lean() : null,
      department ? Department.findOne({ _id: department, workspaceId, isDeleted: { $ne: true } }).select('name').lean() : null,
    ]);
    if (department && !afterDoc) return { error: 'department not found in your workspace', auditEntries };
    auditEntries.push({ field: 'department', beforeValue: beforeDoc?.name || null, afterValue: afterDoc?.name || null });
    employee.department = department || null;
  }

  // designation
  if (designation !== undefined && String(designation || '') !== String(employee.designation || '')) {
    const [beforeDoc, afterDoc] = await Promise.all([
      employee.designation ? Designation.findById(employee.designation).select('name').lean() : null,
      designation ? Designation.findOne({ _id: designation, workspaceId, isDeleted: { $ne: true } }).select('name').lean() : null,
    ]);
    if (designation && !afterDoc) return { error: 'designation not found in your workspace', auditEntries };
    auditEntries.push({ field: 'designation', beforeValue: beforeDoc?.name || null, afterValue: afterDoc?.name || null });
    employee.designation = designation || null;
  }

  // location
  if (location !== undefined && String(location || '') !== String(employee.location || '')) {
    const [beforeDoc, afterDoc] = await Promise.all([
      employee.location ? Location.findById(employee.location).select('name').lean() : null,
      location ? Location.findOne({ _id: location, workspaceId, isDeleted: { $ne: true } }).select('name').lean() : null,
    ]);
    if (location && !afterDoc) return { error: 'location not found in your workspace', auditEntries };
    auditEntries.push({ field: 'location', beforeValue: beforeDoc?.name || null, afterValue: afterDoc?.name || null });
    employee.location = location || null;
  }

  // employmentType
  if (employmentType && employmentType !== employee.employmentType) {
    auditEntries.push({ field: 'employmentType', beforeValue: employee.employmentType, afterValue: employmentType });
    employee.employmentType = employmentType;
  }

  // joiningDate
  if (joiningDate !== undefined) {
    const newDate = joiningDate ? new Date(joiningDate) : null;
    if (newDate && Number.isNaN(newDate.getTime())) return { error: 'joiningDate is not a valid date', auditEntries };
    const oldStr = employee.joiningDate ? employee.joiningDate.toISOString().slice(0, 10) : null;
    const newStr = newDate ? newDate.toISOString().slice(0, 10) : null;
    if (oldStr !== newStr) {
      auditEntries.push({ field: 'joiningDate', beforeValue: oldStr, afterValue: newStr });
      employee.joiningDate = newDate;
    }
  }

  // reportingManager - with self-report + circular-hierarchy guards
  if (reportingManager !== undefined) {
    const employeeIdStr = String(employee._id);

    if (reportingManager === null) {
      if (employee.reportingManager) {
        const before = employee.reportingManagerModel === 'User'
          ? (await User.findById(employee.reportingManager).select('name').lean())?.name
          : (await TeamMember.findById(employee.reportingManager).select('name').lean())?.name;
        auditEntries.push({ field: 'reportingManager', beforeValue: before || null, afterValue: null });
      }
      employee.reportingManager = null;
      employee.reportingManagerModel = null;
    } else {
      if (!reportingManagerModel || !['User', 'TeamMember'].includes(reportingManagerModel)) {
        return { error: 'reportingManagerModel must be "User" or "TeamMember" when reportingManager is set', auditEntries };
      }
      if (String(reportingManager) === employeeIdStr) {
        return { error: 'An employee cannot report to themselves', auditEntries };
      }

      let newManagerName: string | null = null;
      if (reportingManagerModel === 'User') {
        if (String(reportingManager) !== String(workspaceId)) {
          return { error: 'reportingManager User must be the workspace owner', auditEntries };
        }
        newManagerName = (await User.findById(reportingManager).select('name').lean())?.name || 'Workspace owner';
      } else {
        const managerDoc = await TeamMember.findOne({ _id: reportingManager, invitedBy: workspaceId, isDeleted: { $ne: true } }).select('name status').lean();
        if (!managerDoc) return { error: 'reportingManager not found in your team', auditEntries };
        if (managerDoc.status !== 'active') return { error: 'reportingManager must be an active employee', auditEntries };
        // Circular check: the proposed manager cannot be anyone already
        // reporting (directly or indirectly) to this employee.
        const subtree = await getReportingSubtreeIds(employeeIdStr, String(workspaceId));
        if (subtree.includes(String(reportingManager))) {
          return { error: 'This would create a circular reporting relationship', auditEntries };
        }
        newManagerName = managerDoc.name;
      }

      const beforeName = employee.reportingManager
        ? (employee.reportingManagerModel === 'User'
            ? (await User.findById(employee.reportingManager).select('name').lean())?.name
            : (await TeamMember.findById(employee.reportingManager).select('name').lean())?.name)
        : null;

      if (String(employee.reportingManager || '') !== String(reportingManager)) {
        auditEntries.push({ field: 'reportingManager', beforeValue: beforeName || null, afterValue: newManagerName });
      }
      employee.reportingManager = reportingManager;
      employee.reportingManagerModel = reportingManagerModel;
    }
  }

  return { auditEntries };
}

// ─── UPDATE ORG ASSIGNMENT ──────────────────────────────────────────────────
// PATCH /api/employees/:id
// Body: { department, designation, location, employmentType, joiningDate, reportingManager, reportingManagerModel, employeeCode (owner/Admin only), reason }
export async function updateEmployeeOrg(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const employee = await TeamMember.findOne({ _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }

    const { reason } = req.body;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    const applied = await applyOrgFields(employee, req.body, workspaceId);
    if (applied.error) { res.status(400).json({ message: applied.error }); return; }
    const auditEntries = applied.auditEntries;

    // Employee ID (owner / Admin only).
    const accessLevel = await resolveAccessLevel(req);
    const codeResult = await applyEmployeeCode(employee, req.body?.employeeCode, workspaceId, accessLevel === null || accessLevel === 'Admin');
    if (codeResult.error) { res.status(codeResult.status ?? 400).json({ message: codeResult.error }); return; }
    if (codeResult.auditEntry) auditEntries.push(codeResult.auditEntry);

    // Backfill an employee code the first time this employee is touched, if missing
    if (!employee.employeeCode) {
      employee.employeeCode = await generateEmployeeCode(String(workspaceId));
    }

    await employee.save();

    if (auditEntries.length) {
      await EmployeeAuditLog.insertMany(auditEntries.map(e => ({
        workspaceId, employeeId: employee._id, actorId: actor.id, actorModel: actor.model,
        actorName, at: now, reason: reason ? String(reason).trim() : '', ...e,
      })));
    }

    const updated = await TeamMember.findById(employee._id)
      .select('-tempPassword -permissions')
      .populate('role', 'name accessLevel')
      .populate('department', 'name')
      .populate('designation', 'name')
      .populate('location', 'name')
      .populate({ path: 'reportingManager', select: 'name email', strictPopulate: false })
      .lean();

    res.json({ message: 'Employee updated', employee: await enrichEmployee(updated) });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'That Employee ID is already used by another employee' }); return; }
    console.error('[employees/updateOrg]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── ADD / REMOVE EMPLOYEES ─────────────────────────────────────────────────
// Every team member is a CRM user; only some are employees. These endpoints
// move a user in and out of the Employee Directory without touching their login.

/**
 * GET /api/employees/candidates?q=
 * Every CRM user in the workspace, flagged with whether they are already an
 * employee - the list the "Add Employee" pop-up chooses from.
 */
export async function listEmployeeCandidates(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const filter: Record<string, any> = { invitedBy: workspaceId, isDeleted: { $ne: true }, status: { $ne: 'archived' } };
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: rx }, { email: rx }];
    }
    const users = await TeamMember.find(filter)
      .select('name email status isEmployee employeeCode role')
      .sort({ name: 1 })
      .limit(300)
      .lean();

    // Look roles up separately so one bad/missing role on a legacy record
    // (vendors, partners, old test users) never fails the whole list.
    const roleIds = [...new Set(
      users.map((u: any) => u.role).filter((r: any) => r && isValidObjectId(String(r))).map(String),
    )];
    const roles = roleIds.length ? await Role.find({ _id: { $in: roleIds } }).select('name').lean() : [];
    const roleById = new Map(roles.map((r: any) => [String(r._id), r]));

    users.sort((a: any, b: any) => String(a.name || '').localeCompare(String(b.name || ''), 'en'));

    res.json({
      users: users.map((u: any) => {
        const r: any = roleById.get(String(u.role));
        return {
          _id: u._id, name: u.name, email: u.email, status: u.status,
          role: r ? { _id: r._id, name: r.name } : null,
          isEmployee: u.isEmployee === true,
          employeeCode: u.employeeCode || null,
        };
      }),
    });
  } catch (err) {
    console.error('[employees/candidates]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/**
 * POST /api/employees
 * Body: { memberId, department?, designation?, location?, employmentType?, joiningDate?,
 *         reportingManager?, reportingManagerModel?, teamIds?: [id] }
 * Makes an existing CRM user an employee and records their organisation details in one step.
 */
export async function addEmployee(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { memberId, teamIds } = req.body || {};
    if (!memberId || !isValidObjectId(String(memberId))) {
      res.status(400).json({ message: 'Choose a CRM user to add as an employee' });
      return;
    }
    const employee = await TeamMember.findOne({ _id: memberId, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!employee) { res.status(404).json({ message: 'That user was not found in your CRM' }); return; }
    if (employee.status === 'archived') { res.status(400).json({ message: 'An archived user cannot be added as an employee' }); return; }
    if (employee.isEmployee === true) { res.status(409).json({ message: `${employee.name} is already an employee` }); return; }

    const applied = await applyOrgFields(employee, req.body, workspaceId);
    if (applied.error) { res.status(400).json({ message: applied.error }); return; }

    // Optional hand-typed Employee ID (owner / Admin only); otherwise auto-generated below.
    const addLevel = await resolveAccessLevel(req);
    const codeResult = await applyEmployeeCode(employee, req.body?.employeeCode, workspaceId, addLevel === null || addLevel === 'Admin');
    if (codeResult.error) { res.status(codeResult.status ?? 400).json({ message: codeResult.error }); return; }
    if (codeResult.auditEntry) applied.auditEntries.push(codeResult.auditEntry);

    employee.isEmployee = true;
    employee.employeeSince = new Date();
    if (!employee.employeeCode) employee.employeeCode = await generateEmployeeCode(String(workspaceId));
    await employee.save();

    // Optional: put them straight into teams.
    let teamsJoined = 0;
    if (Array.isArray(teamIds) && teamIds.length) {
      const ids = teamIds.map(String).filter((id) => isValidObjectId(id));
      const r = await EmployeeTeam.updateMany(
        { _id: { $in: ids }, workspaceId, isDeleted: { $ne: true } },
        { $addToSet: { members: employee._id } },
      );
      teamsJoined = r.modifiedCount || 0;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();
    await EmployeeAuditLog.insertMany([
      { field: 'employee', beforeValue: null, afterValue: 'Added as employee' },
      ...applied.auditEntries,
    ].map((e) => ({ workspaceId, employeeId: employee._id, actorId: actor.id, actorModel: actor.model, actorName, at: now, reason: '', ...e })));

    const created = await TeamMember.findById(employee._id)
      .select('-tempPassword -permissions')
      .populate('role', 'name accessLevel')
      .populate('department', 'name')
      .populate('designation', 'name')
      .populate('location', 'name')
      .populate({ path: 'reportingManager', select: 'name email', strictPopulate: false })
      .lean();
    res.status(201).json({ message: `${employee.name} was added as an employee`, employee: await enrichEmployee(created), teamsJoined });
  } catch (err) {
    console.error('[employees/add]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/**
 * DELETE /api/employees/:id
 * Takes someone OUT of the Employee Directory. They stay a CRM user and can still
 * log in; their organisation details are kept in case they are added again.
 */
export async function removeEmployee(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const employee = await TeamMember.findOne({ _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }
    if (employee.isEmployee !== true) { res.status(400).json({ message: `${employee.name} is not an employee` }); return; }

    employee.isEmployee = false;
    employee.employeeSince = null;
    await employee.save();
    // Employee teams are groups of employees.
    await EmployeeTeam.updateMany({ workspaceId, members: employee._id }, { $pull: { members: employee._id } });

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    await EmployeeAuditLog.create({
      workspaceId, employeeId: employee._id, field: 'employee', beforeValue: 'Employee', afterValue: 'Removed from employees',
      actorId: actor.id, actorModel: actor.model, actorName, at: new Date(), reason: String(req.body?.reason || '').trim(),
    });
    res.json({ message: `${employee.name} was removed from employees. They are still a CRM user.` });
  } catch (err) {
    console.error('[employees/remove]', err);
    res.status(500).json({ message: 'Server error' });
  }
}


// ─── AUDIT TRAIL ─────────────────────────────────────────────────────────
// GET /api/employees/:id/audit
export async function getEmployeeAudit(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const exists = await TeamMember.exists({ _id: req.params.id, invitedBy: workspaceId, isDeleted: { $ne: true } });
    if (!exists) { res.status(404).json({ message: 'Employee not found' }); return; }

    const entries = await EmployeeAuditLog.find({ workspaceId, employeeId: req.params.id })
      .sort({ at: -1 })
      .limit(200)
      .lean();

    res.json({ entries });
  } catch (err) {
    console.error('[employees/audit]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── ORG MASTER DATA: Departments / Designations / Locations ──────────────
// Small, identical CRUD set for each — kept together since they're one
// concept (configurable directory dropdowns) with three names.

type OrgModel = typeof Department | typeof Designation | typeof Location;

async function listOrgEntries(model: OrgModel, req: Request, res: Response, label: string) {
  try {
    const workspaceId = (req as any).workspaceId;
    const entries = await (model as any).find({ workspaceId, isDeleted: { $ne: true } }).sort({ name: 1 }).lean();
    res.json({ [label]: entries });
  } catch (err) {
    console.error(`[employees/${label}/list]`, err);
    res.status(500).json({ message: 'Server error' });
  }
}

async function createOrgEntry(model: OrgModel, req: Request, res: Response, label: string) {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, description } = req.body;
    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }
    const entry = await (model as any).create({ workspaceId, name: String(name).trim(), description: description || '' });
    res.status(201).json({ message: `${label.slice(0, -1)} created`, entry });
  } catch (err: any) {
    if (err.code === 11000) { res.status(409).json({ message: `A ${label.slice(0, -1)} with this name already exists` }); return; }
    console.error(`[employees/${label}/create]`, err);
    res.status(500).json({ message: 'Server error' });
  }
}

async function updateOrgEntry(model: OrgModel, req: Request, res: Response, label: string) {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, description } = req.body;
    const update: any = {};
    if (name != null && String(name).trim()) update.name = String(name).trim();
    if (description !== undefined) update.description = description;

    const entry = await (model as any).findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      update,
      { returnDocument: 'after' }
    );
    if (!entry) { res.status(404).json({ message: `${label.slice(0, -1)} not found` }); return; }
    res.json({ message: `${label.slice(0, -1)} updated`, entry });
  } catch (err: any) {
    if (err.code === 11000) { res.status(409).json({ message: `A ${label.slice(0, -1)} with this name already exists` }); return; }
    console.error(`[employees/${label}/update]`, err);
    res.status(500).json({ message: 'Server error' });
  }
}

async function deleteOrgEntry(model: OrgModel, req: Request, res: Response, label: string) {
  try {
    const workspaceId = (req as any).workspaceId;
    // Guard: don't silently orphan employees still assigned to this entry.
    const inUseField = model === Department ? 'department' : model === Designation ? 'designation' : 'location';
    // An office can also be one of someone's additional offices.
    const assigned = inUseField === 'location'
      ? { $or: [{ location: req.params.id }, { extraOffices: req.params.id, location: { $ne: null } }] }
      : { [inUseField]: req.params.id };
    const inUse = await TeamMember.exists({ invitedBy: workspaceId, isDeleted: { $ne: true }, ...assigned } as any);
    if (inUse) {
      res.status(400).json({ message: `Cannot delete — one or more employees are still assigned to this ${label.slice(0, -1)}. Reassign them first.` });
      return;
    }
    const entry = await (model as any).findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!entry) { res.status(404).json({ message: `${label.slice(0, -1)} not found` }); return; }
    res.json({ message: `${label.slice(0, -1)} deleted` });
  } catch (err) {
    console.error(`[employees/${label}/delete]`, err);
    res.status(500).json({ message: 'Server error' });
  }
}

export const listDepartments  = (req: Request, res: Response) => listOrgEntries(Department, req, res, 'departments');
export const createDepartment = (req: Request, res: Response) => createOrgEntry(Department, req, res, 'departments');
export const updateDepartment = (req: Request, res: Response) => updateOrgEntry(Department, req, res, 'departments');
export const deleteDepartment = (req: Request, res: Response) => deleteOrgEntry(Department, req, res, 'departments');

export const listDesignations  = (req: Request, res: Response) => listOrgEntries(Designation, req, res, 'designations');
export const createDesignation = (req: Request, res: Response) => createOrgEntry(Designation, req, res, 'designations');
export const updateDesignation = (req: Request, res: Response) => updateOrgEntry(Designation, req, res, 'designations');
export const deleteDesignation = (req: Request, res: Response) => deleteOrgEntry(Designation, req, res, 'designations');

export const listLocations  = (req: Request, res: Response) => listOrgEntries(Location, req, res, 'locations');
export const createLocation = (req: Request, res: Response) => createOrgEntry(Location, req, res, 'locations');
export const updateLocation = (req: Request, res: Response) => updateOrgEntry(Location, req, res, 'locations');
export const deleteLocation = (req: Request, res: Response) => deleteOrgEntry(Location, req, res, 'locations');