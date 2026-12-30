import { checkName, checkJobTitle } from '../utils/registrationValidation';
import { Request, Response } from 'express';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { parseStoredPhone, validatePhone } from '../utils/phone';

// "My profile" — one place to read back everything the signed-in person gave us during
// registration, and to edit the personal part of it.
//
//  • Owner  (User)       → personal + company + business + chosen modules + referral code.
//  • Member (TeamMember) → name/email, their HR record (role, department, ...) read-only,
//                          and the workspace's company NAME only. Members never receive the
//                          owner's legal/tax/address data — they couldn't read it before
//                          (see getMe) and this page must not become a back door to it.
//
// Company, business and module edits are NOT handled here: the profile page reuses the
// registration endpoints (POST /auth/profile/company | business | modules), which already
// carry the right validation and the owner/admin access check.

const MAX_TEXT = 100;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const nameOf = (v: any): string => (v && typeof v === 'object' && typeof v.name === 'string' ? v.name : '');

/** Trim + length-check an optional text field. Returns undefined when not sent. */
function cleanText(value: unknown, label: string): { value?: string; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'string') return { error: `${label} must be text` };
  const v = value.trim();
  if (v.length < 1) return { error: `${label} cannot be empty` };
  if (v.length > MAX_TEXT) return { error: `${label} must be at most ${MAX_TEXT} characters` };
  return { value: v };
}

/** Profile edits use the same name / job-title rules as sign-up (D-10), so they can't store what registration refuses. */
function strictText(value: unknown, check: typeof checkName): { value?: string; error?: string } {
  if (value === undefined) return {};
  const c = check(value);
  return c.error !== undefined ? { error: c.error } : { value: c.value };
}

function ownerPersonal(u: any) {
  const parsed = parseStoredPhone(u.phone, u.phoneCountryIso);
  return {
    name: str(u.name),
    jobTitle: str(u.jobTitle),
    email: str(u.email),
    phone: str(u.phone),
    phoneCountryIso: parsed.countryIso,
    phoneNumber: parsed.national,
    isVerified: u.isVerified === true,
    memberSince: u.createdAt ?? null,
  };
}

// GET /api/auth/profile
export async function getProfile(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType } = req as any;

    // ── Team member ─────────────────────────────────────────────────────────
    if (accountType === 'member') {
      const member: any = await TeamMember.findById(userId)
        .select('name email role status employeeCode department designation location employmentType joiningDate reportingManager reportingManagerModel isEmployee invitedBy createdAt')
        .populate([
          { path: 'role', select: 'name accessLevel' },
          { path: 'department', select: 'name' },
          { path: 'designation', select: 'name' },
          { path: 'location', select: 'name' },
          { path: 'reportingManager', select: 'name' },
        ])
        .lean();
      if (!member) {
        res.status(404).json({ message: 'Member not found' });
        return;
      }
      const owner: any = await User.findById(member.invitedBy).select('company').lean();

      res.json({
        profile: {
          accountType: 'member',
          canEditWorkspace: false,
          personal: {
            name: str(member.name),
            email: str(member.email),
            memberSince: member.createdAt ?? null,
          },
          work: {
            roleName: nameOf(member.role),
            accessLevel: str(member.role?.accessLevel),
            status: str(member.status),
            isEmployee: member.isEmployee === true,
            employeeCode: str(member.employeeCode),
            department: nameOf(member.department),
            designation: nameOf(member.designation),
            location: nameOf(member.location),
            employmentType: str(member.employmentType),
            joiningDate: member.joiningDate ?? null,
            reportingManager: nameOf(member.reportingManager),
          },
          company: { name: str(owner?.company?.name) },
        },
      });
      return;
    }

    // ── Workspace owner ─────────────────────────────────────────────────────
    const user: any = await User.findById(userId)
      .select('name jobTitle email phone phoneCountryIso isVerified company business selectedModules referral createdAt')
      .lean();
    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    const c = user.company || {};
    const b = user.business || {};
    res.json({
      profile: {
        accountType: 'owner',
        canEditWorkspace: true,
        personal: ownerPersonal(user),
        company: {
          name: str(c.name),
          website: str(c.website),
          industry: str(c.industry),
          size: str(c.size),
        },
        business: {
          legalEntity: str(b.legalEntity),
          taxId: str(b.taxId),
          country: str(b.country),
          zip: str(b.zip),
          address: str(b.address),
          city: str(b.city),
          state: str(b.state),
        },
        // Picked on the signup "choose your modules" step. getMe still doesn't echo this;
        // it is only returned here, to the owner, on their own profile.
        selectedModules: Array.isArray(user.selectedModules) ? user.selectedModules : [],
        referralCode: user.referral?.code || null,
      },
    });
  } catch (err) {
    console.error('[profile:get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/auth/profile   { name?, jobTitle?, phone?, countryIso? }
export async function updateProfile(req: Request, res: Response): Promise<void> {
  try {
    const { userId, accountType } = req as any;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

    const name = strictText(body.name, checkName);
    if (name.error) {
      res.status(400).json({ message: name.error });
      return;
    }

    // ── Team member: name only ──────────────────────────────────────────────
    if (accountType === 'member') {
      if (body.jobTitle !== undefined || body.phone !== undefined) {
        res.status(400).json({ message: 'Only your name can be changed here. Your other details are managed by your workspace admin.' });
        return;
      }
      if (name.value === undefined) {
        res.status(400).json({ message: 'Nothing to update' });
        return;
      }
      const member: any = await TeamMember.findByIdAndUpdate(
        userId,
        { $set: { name: name.value } },
        { returnDocument: 'after' },
      );
      if (!member) {
        res.status(404).json({ message: 'Member not found' });
        return;
      }
      res.json({ message: 'Profile updated', personal: { name: str(member.name), email: str(member.email) } });
      return;
    }

    // ── Workspace owner ─────────────────────────────────────────────────────
    const jobTitle = strictText(body.jobTitle, checkJobTitle);
    if (jobTitle.error) {
      res.status(400).json({ message: jobTitle.error });
      return;
    }

    const set: Record<string, unknown> = {};
    if (name.value !== undefined) set.name = name.value;
    if (jobTitle.value !== undefined) set.jobTitle = jobTitle.value;

    if (body.phone !== undefined || body.countryIso !== undefined) {
      // Same server-side rules as registration; stored the same way ("+91 9876543210").
      const check = validatePhone(body.countryIso, body.phone, { strict: true });
      if (!check.valid) {
        res.status(400).json({ message: check.message });
        return;
      }
      set.phone = check.formatted;
      set.phoneCountryIso = String(body.countryIso).toUpperCase();
    }

    if (Object.keys(set).length === 0) {
      res.status(400).json({ message: 'Nothing to update' });
      return;
    }

    const user: any = await User.findByIdAndUpdate(
      userId,
      { $set: set },
      { returnDocument: 'after', runValidators: true },
    );
    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    res.json({ message: 'Profile updated', personal: ownerPersonal(user) });
  } catch (err) {
    console.error('[profile:update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
