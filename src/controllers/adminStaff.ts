import { Request, Response } from 'express';
import mongoose from 'mongoose';
import AdminStaff, { AdminStaffType } from '../models/AdminStaff';
import SuperAdmin from '../models/SuperAdmin';
import BlogAuthor from '../models/BlogAuthor';
import { ADMIN_MODULES, normalizePermissions } from '../config/adminPermissions';
import { safeLoginUrl, sendStaffAccessEmail } from '../services/adminStaffEmail';

// Everything in here is super-admin only (see routes/adminStaff.ts).

const TYPES: AdminStaffType[] = ['staff', 'author'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function passwordProblem(pw: unknown): string | null {
  if (typeof pw !== 'string') return 'password is required';
  if (pw.length < 8) return 'Password must be at least 8 characters';
  if (pw.length > 72) return 'Password must be at most 72 characters';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'Password must contain at least one letter and one number';
  return null;
}

function publicStaff(s: any) {
  return {
    id: String(s._id),
    name: s.name,
    email: s.email,
    type: s.type,
    permissions: s.permissions || {},
    isActive: s.isActive,
    ownPostsOnly: !!s.ownPostsOnly,
    blogAuthor: s.blogAuthor && typeof s.blogAuthor === 'object' && s.blogAuthor.name
      ? { id: String(s.blogAuthor._id), name: s.blogAuthor.name, position: s.blogAuthor.position }
      : (s.blogAuthor ? { id: String(s.blogAuthor), name: '', position: '' } : null),
    visibleAuthors: (s.visibleAuthors || []).map((a: any) =>
      a && typeof a === 'object' && a.name !== undefined ? { id: String(a._id), name: a.name } : { id: String(a?._id ?? a), name: '' }),
    lastLoginAt: s.lastLoginAt || null,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

async function resolveBlogAuthor(value: unknown): Promise<{ ok: true; id: string | null } | { ok: false; message: string }> {
  if (value === undefined || value === null || value === '') return { ok: true, id: null };
  if (!mongoose.Types.ObjectId.isValid(String(value))) return { ok: false, message: 'blogAuthorId must be a valid author id' };
  const exists = await BlogAuthor.exists({ _id: String(value) });
  if (!exists) return { ok: false, message: 'That blog author profile does not exist' };
  return { ok: true, id: String(value) };
}

/** visibleAuthorIds: array of BlogAuthor ids (max 200). Undefined = not provided. */
async function resolveAuthorIds(value: unknown): Promise<{ ok: true; ids: string[] | undefined } | { ok: false; message: string }> {
  if (value === undefined) return { ok: true, ids: undefined };
  if (!Array.isArray(value)) return { ok: false, message: 'visibleAuthorIds must be a list of author ids' };
  const ids = Array.from(new Set(value.map(String)));
  if (ids.length > 200) return { ok: false, message: 'Too many authors selected (max 200)' };
  if (ids.some((i) => !mongoose.Types.ObjectId.isValid(i))) return { ok: false, message: 'visibleAuthorIds contains an invalid id' };
  if (ids.length) {
    const found = await BlogAuthor.countDocuments({ _id: { $in: ids } });
    if (found !== ids.length) return { ok: false, message: 'One or more selected authors no longer exist' };
  }
  return { ok: true, ids };
}

// GET /api/superadmin/staff/meta — the permission catalogue the form is built from
export function getStaffMeta(_req: Request, res: Response): void {
  res.json({
    types: TYPES,
    modules: ADMIN_MODULES,
    implications: ['write ⇒ read', 'update ⇒ write + read', 'delete ⇒ read'],
  });
}

// GET /api/superadmin/staff?search=&type=&status=&page=&limit=
export async function listStaff(req: Request, res: Response): Promise<void> {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const type = typeof req.query.type === 'string' ? req.query.type : '';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '20'), 10) || 20));

    const filter: Record<string, any> = {};
    if (TYPES.includes(type as AdminStaffType)) filter.type = type;
    if (status === 'active') filter.isActive = true;
    if (status === 'inactive') filter.isActive = false;
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: rx }, { email: rx }];
    }

    const [total, rows] = await Promise.all([
      AdminStaff.countDocuments(filter),
      AdminStaff.find(filter)
        .populate('blogAuthor', 'name position').populate('visibleAuthors', 'name position')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);

    res.json({
      staff: rows.map(publicStaff),
      pagination: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) {
    console.error('[adminStaff/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/superadmin/staff/:id
export async function getStaff(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const s = await AdminStaff.findById(id).populate('blogAuthor', 'name position').populate('visibleAuthors', 'name position').lean();
    if (!s) { res.status(404).json({ message: 'Staff member not found' }); return; }
    res.json({ staff: publicStaff(s) });
  } catch (err) {
    console.error('[adminStaff/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/superadmin/staff
// { name, email, password, type, permissions, ownPostsOnly?, blogAuthorId?, isActive? }
export async function createStaff(req: Request, res: Response): Promise<void> {
  try {
    const { name, email, password, type, permissions, ownPostsOnly, blogAuthorId, visibleAuthorIds, isActive, sendEmail, loginUrl } = req.body || {};

    if (typeof name !== 'string' || name.trim().length < 2) { res.status(400).json({ message: 'Name is required (min 2 characters)' }); return; }
    const normEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
    if (!EMAIL_RE.test(normEmail)) { res.status(400).json({ message: 'A valid email is required' }); return; }
    const pwProblem = passwordProblem(password);
    if (pwProblem) { res.status(400).json({ message: pwProblem }); return; }
    const finalType: AdminStaffType = TYPES.includes(type) ? type : 'staff';

    // One login per email across both admin tables, since the login form tries super admins first.
    const [staffTaken, adminTaken] = await Promise.all([
      AdminStaff.exists({ email: normEmail }),
      SuperAdmin.exists({ email: normEmail }),
    ]);
    if (staffTaken || adminTaken) { res.status(409).json({ message: 'An admin account with this email already exists' }); return; }

    const author = await resolveBlogAuthor(blogAuthorId);
    if (!author.ok) { res.status(400).json({ message: author.message }); return; }

    const visible = await resolveAuthorIds(visibleAuthorIds);
    if (!visible.ok) { res.status(400).json({ message: visible.message }); return; }

    const doc = await AdminStaff.create({
      name: name.trim(),
      email: normEmail,
      password,
      type: finalType,
      permissions: normalizePermissions(permissions),
      isActive: isActive === false ? false : true,
      // Authors default to "only my own posts"; staff default to everything their permission allows.
      ownPostsOnly: typeof ownPostsOnly === 'boolean' ? ownPostsOnly : finalType === 'author',
      blogAuthor: author.id || undefined,
      visibleAuthors: visible.ids || [],
      createdBy: (req as any).userId,
    });

    const saved = await AdminStaff.findById(doc._id).populate('blogAuthor', 'name position').populate('visibleAuthors', 'name position').lean();

    // Optional: email the sign-in details. A mail problem never blocks account creation.
    let email_: { sent: boolean; error?: string } | null = null;
    if (sendEmail === true) {
      const url = safeLoginUrl(loginUrl);
      email_ = url
        ? await sendStaffAccessEmail({ to: normEmail, name: doc.name, loginUrl: url, password, reset: false })
        : { sent: false, error: 'No valid sign-in URL available (set ADMIN_PANEL_URL).' };
    }
    res.status(201).json({ message: 'Account created', staff: publicStaff(saved), email: email_ });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'An admin account with this email already exists' }); return; }
    console.error('[adminStaff/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/superadmin/staff/:id
// Any of: name, email, type, permissions, ownPostsOnly, blogAuthorId (null clears), isActive
export async function updateStaff(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const staff = await AdminStaff.findById(id);
    if (!staff) { res.status(404).json({ message: 'Staff member not found' }); return; }

    const { name, email, type, permissions, ownPostsOnly, blogAuthorId, visibleAuthorIds, isActive } = req.body || {};

    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length < 2) { res.status(400).json({ message: 'Name must be at least 2 characters' }); return; }
      staff.name = name.trim();
    }
    if (email !== undefined) {
      const normEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
      if (!EMAIL_RE.test(normEmail)) { res.status(400).json({ message: 'A valid email is required' }); return; }
      if (normEmail !== staff.email) {
        const [staffTaken, adminTaken] = await Promise.all([
          AdminStaff.exists({ email: normEmail, _id: { $ne: staff._id } }),
          SuperAdmin.exists({ email: normEmail }),
        ]);
        if (staffTaken || adminTaken) { res.status(409).json({ message: 'An admin account with this email already exists' }); return; }
        staff.email = normEmail;
      }
    }
    if (type !== undefined) {
      if (!TYPES.includes(type)) { res.status(400).json({ message: `type must be one of: ${TYPES.join(', ')}` }); return; }
      staff.type = type;
    }
    if (permissions !== undefined) {
      staff.permissions = normalizePermissions(permissions);
      staff.markModified('permissions');
    }
    if (typeof ownPostsOnly === 'boolean') staff.ownPostsOnly = ownPostsOnly;
    if (blogAuthorId !== undefined) {
      const author = await resolveBlogAuthor(blogAuthorId);
      if (!author.ok) { res.status(400).json({ message: author.message }); return; }
      staff.blogAuthor = (author.id || undefined) as any;
    }
    if (visibleAuthorIds !== undefined) {
      const visible = await resolveAuthorIds(visibleAuthorIds);
      if (!visible.ok) { res.status(400).json({ message: visible.message }); return; }
      staff.visibleAuthors = (visible.ids || []) as any;
    }
    if (typeof isActive === 'boolean') staff.isActive = isActive;

    await staff.save();
    const saved = await AdminStaff.findById(staff._id).populate('blogAuthor', 'name position').populate('visibleAuthors', 'name position').lean();
    res.json({ message: 'Account updated', staff: publicStaff(saved) });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'An admin account with this email already exists' }); return; }
    console.error('[adminStaff/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/superadmin/staff/:id/reset-password  { password }
export async function resetStaffPassword(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const problem = passwordProblem(req.body?.password);
    if (problem) { res.status(400).json({ message: problem }); return; }

    const staff = await AdminStaff.findById(id).select('+password');
    if (!staff) { res.status(404).json({ message: 'Staff member not found' }); return; }
    staff.password = req.body.password;
    staff.tokenVersion = (staff.tokenVersion || 0) + 1; // signs them out everywhere
    await staff.save();

    let email_: { sent: boolean; error?: string } | null = null;
    if (req.body?.sendEmail === true) {
      const url = safeLoginUrl(req.body?.loginUrl);
      email_ = url
        ? await sendStaffAccessEmail({ to: staff.email, name: staff.name, loginUrl: url, password: req.body.password, reset: true })
        : { sent: false, error: 'No valid sign-in URL available (set ADMIN_PANEL_URL).' };
    }
    res.json({ message: 'Password reset. They have been signed out everywhere.', email: email_ });
  } catch (err) {
    console.error('[adminStaff/reset-password]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/superadmin/staff/:id
export async function deleteStaff(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const removed = await AdminStaff.findByIdAndDelete(id);
    if (!removed) { res.status(404).json({ message: 'Staff member not found' }); return; }
    // Content they created (posts, terms…) stays; only the login is removed.
    res.json({ message: 'Account deleted' });
  } catch (err) {
    console.error('[adminStaff/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/superadmin/staff/me/change-password  (used by staff themselves — see routes)
export async function changeOwnPassword(req: Request, res: Response): Promise<void> {
  try {
    if ((req as any).accountType !== 'staff') {
      res.status(400).json({ message: 'Super admin passwords are not managed here' });
      return;
    }
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || !currentPassword) { res.status(400).json({ message: 'currentPassword is required' }); return; }
    const problem = passwordProblem(newPassword);
    if (problem) { res.status(400).json({ message: problem }); return; }

    const staff = await AdminStaff.findById((req as any).userId).select('+password');
    if (!staff) { res.status(404).json({ message: 'Account not found' }); return; }
    if (!(await staff.comparePassword(currentPassword))) { res.status(401).json({ message: 'Current password is incorrect' }); return; }
    staff.password = newPassword;
    staff.tokenVersion = (staff.tokenVersion || 0) + 1;
    await staff.save();
    res.json({ message: 'Password changed. Please sign in again.' });
  } catch (err) {
    console.error('[adminStaff/change-password]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
