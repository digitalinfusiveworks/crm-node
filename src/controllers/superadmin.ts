import { Request, Response } from 'express';
import mongoose from 'mongoose';
import SuperAdmin from '../models/SuperAdmin';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { signToken } from './auth';
import bcrypt from 'bcryptjs';
import AdminStaff from '../models/AdminStaff';
import { forgetSuspension } from '../services/workspaceAccess';
import Subscription from '../models/Subscription';
// POST /api/superadmin/login


export async function superAdminLogin(req: Request, res: Response): Promise<void> {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      res.status(400).json({ message: 'email and password are required' });
      return;
    }

    const normalizedEmail = String(email).toLowerCase().trim();
    const admin = await SuperAdmin.findOne({ email: normalizedEmail });

    // No super admin with this email → try the staff/author accounts the super admin created.
    if (!admin) {
      await staffLogin(normalizedEmail, String(password), res);
      return;
    }
    if (!admin.isActive) {
      res.status(401).json({ message: 'Invalid email or password' });
      return;
    }

    const isMatch = await admin.comparePassword(password);
    if (!isMatch) {
      res.status(401).json({ message: 'Invalid email or password' });
      return;
    }

    const token = signToken(admin._id as unknown as string, { accountType: 'superadmin' });

    res.json({
      message: 'Login successful',
      token,
      admin: {
        id: admin._id,
        name: admin.name,
        email: admin.email,
        accountType: 'superadmin',
      },
    });
  } catch (err) {
    console.error('[superadmin/login]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// A hash nobody knows the password to: lets an unknown email still cost one bcrypt compare,
// so response time doesn't reveal which emails are real accounts.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

function staffPayload(s: any) {
  return {
    id: s._id,
    name: s.name,
    email: s.email,
    accountType: 'staff' as const,
    staffType: s.type,
    permissions: s.permissions || {},
    ownPostsOnly: !!s.ownPostsOnly,
  };
}

async function staffLogin(email: string, password: string, res: Response): Promise<void> {
  const staff = await AdminStaff.findOne({ email }).select('+password');
  const ok = await bcrypt.compare(password, staff?.password ?? DUMMY_HASH);
  if (!staff || !ok) {
    res.status(401).json({ message: 'Invalid email or password' });
    return;
  }
  if (!staff.isActive) {
    res.status(403).json({ message: 'Your account has been deactivated. Contact the super admin.' });
    return;
  }
  staff.lastLoginAt = new Date();
  await staff.save();
  const token = signToken(staff._id as unknown as string, { accountType: 'staff', tv: staff.tokenVersion || 0 });
  res.json({ message: 'Login successful', token, admin: staffPayload(staff) });
}

// GET /api/superadmin/me  (super admin or staff)
export async function getSuperAdminMe(req: Request, res: Response): Promise<void> {
  try {
    if ((req as any).accountType === 'staff') {
      const staff = await AdminStaff.findById((req as any).userId);
      if (!staff) { res.status(404).json({ message: 'Account not found' }); return; }
      res.json({ admin: staffPayload(staff) });
      return;
    }
    const admin = await SuperAdmin.findById((req as any).userId);
    if (!admin) {
      res.status(404).json({ message: 'Super admin not found' });
      return;
    }

    res.json({
      admin: {
        id: admin._id,
        name: admin.name,
        email: admin.email,
        accountType: 'superadmin',
      },
    });
  } catch (err) {
    console.error('[superadmin/me]', err);
    res.status(500).json({ message: 'Server error' });
  }
}


type PlanBucket = 'premium' | 'trial' | 'expired' | 'free';

/** One workspace's plan in plain fields: what it is, what it has (modules, seats incl. the owner's free seat) and when it runs out. */
export function describePlan(s: any, bucket: PlanBucket) {
  if (!s || bucket === 'free') return { bucket, planName: 'Free', modules: [] as string[], seats: 1, billingType: null, termMonths: null, startedAt: null, endsAt: null, daysLeft: null };
  const endsAt = bucket === 'trial' ? s.trialEnd : s.currentPeriodEnd || s.trialEnd || null;
  return {
    bucket, planName: bucket === 'trial' ? 'Free trial' : s.planCode, modules: (s.modules || []) as string[], seats: (s.seats || 0) + 1,
    billingType: s.billingType || null, termMonths: s.termMonths || null, startedAt: s.trialStart || s.createdAt || null, endsAt: endsAt || null,
    daysLeft: endsAt ? Math.max(0, Math.ceil((new Date(endsAt).getTime() - Date.now()) / 86_400_000)) : null,
  };
}
const LIVE_PLAN = ['trialing', 'active', 'past_due'] as const;
const PLAN_STATUSES = ['trialing', 'active', 'past_due', 'expired', 'cancelled'] as const;

/** Which workspaces are premium, on the free trial, expired, or free (pure sets in; one query each out). */
async function planBuckets() {
  const [liveActive, trialing, ended, total] = await Promise.all([
    Subscription.distinct('workspaceId', { isExtra: { $ne: true }, status: { $in: ['active', 'past_due'] } }),
    Subscription.distinct('workspaceId', { isExtra: { $ne: true }, status: 'trialing' }),
    Subscription.distinct('workspaceId', { isExtra: { $ne: true }, status: { $in: ['expired', 'cancelled'] }, $or: [{ paidCount: { $gt: 0 } }, { trialStart: { $exists: true } }] }),
    User.countDocuments({}),
  ]);
  const premium = new Set(liveActive.map(String));
  const trial = new Set(trialing.map(String).filter((id) => !premium.has(id)));
  const expired = new Set(ended.map(String).filter((id) => !premium.has(id) && !trial.has(id)));
  const toIds = (s: Set<string>) => [...s].map((id) => new mongoose.Types.ObjectId(id));
  return {
    premium, trial, expired,
    ids: { premium: toIds(premium), trial: toIds(trial), expired: toIds(expired) },
    counts: { total, premium: premium.size, trial: trial.size, expired: expired.size, free: Math.max(0, total - premium.size - trial.size - expired.size) },
  };
}

const escapeRx = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const csv = (v: unknown): string[] => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);

// GET /api/superadmin/workspaces?search=&page=&limit=&plan=premium,trial&status=active|suspended&onboarding=complete|pending
//     &modules=crm,hrms&endsInDays=7&sort=newest|oldest|name
export async function listWorkspaces(req: Request, res: Response): Promise<void> {
  try {
    const search = (req.query.search as string | undefined)?.trim();
    const page  = Math.max(1, parseInt(String(req.query.page  || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '20'), 10) || 20));

    const and: any[] = [];
    if (search) {
      const rx = new RegExp(escapeRx(search), 'i');
      and.push({ $or: [{ name: rx }, { email: rx }, { 'company.name': rx }] });
    }
    const buckets = await planBuckets();
    const plans = csv(req.query.plan).filter((x): x is PlanBucket => ['premium', 'trial', 'expired', 'free'].includes(x));
    if (plans.length) {
      const ids: any[] = [];
      for (const p of plans) {
        if (p === 'free') continue;
        ids.push(...buckets.ids[p]);
      }
      const ors: any[] = [];
      if (ids.length) ors.push({ _id: { $in: ids } });
      if (plans.includes('free')) ors.push({ _id: { $nin: [...buckets.ids.premium, ...buckets.ids.trial, ...buckets.ids.expired] } });
      and.push({ $or: ors });
    }
    const status = String(req.query.status || '');
    if (status === 'suspended') and.push({ suspendedAt: { $ne: null } });
    else if (status === 'active') and.push({ suspendedAt: null });
    const onboarding = String(req.query.onboarding || '');
    if (onboarding === 'complete') and.push({ onboardingComplete: true });
    else if (onboarding === 'pending') and.push({ onboardingComplete: { $ne: true } });

    // Filters that look at the running plan itself: modules it has, and runs out within N days.
    const modulesWanted = csv(req.query.modules);
    const endsInDays = Math.max(0, parseInt(String(req.query.endsInDays || '0'), 10) || 0);
    if (modulesWanted.length || endsInDays) {
      const soon = new Date(Date.now() + endsInDays * 86_400_000);
      const sf: any = { isExtra: { $ne: true }, status: { $in: ['active', 'past_due', 'trialing'] } };
      if (modulesWanted.length) sf.modules = { $in: modulesWanted };
      if (endsInDays) sf.$or = [{ status: 'trialing', trialEnd: { $lte: soon } }, { status: { $ne: 'trialing' }, currentPeriodEnd: { $lte: soon } }];
      and.push({ _id: { $in: await Subscription.distinct('workspaceId', sf) } });
    }
    const filter: any = and.length ? { $and: and } : {};
    const sortBy = String(req.query.sort || 'newest');
    const sort: any = sortBy === 'oldest' ? { createdAt: 1 } : sortBy === 'name' ? { name: 1 } : { createdAt: -1 };

    const [total, owners] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .select('name email jobTitle phone company isVerified onboardingComplete createdAt accountManagerId suspendedAt suspendedReason')
        .populate('accountManagerId', 'name designation status')
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit),
    ]);

    const ownerIds = owners.map((o) => o._id);
    const counts = await TeamMember.aggregate([
      { $match: { invitedBy: { $in: ownerIds } } },
      { $group: { _id: '$invitedBy', count: { $sum: 1 } } },
    ]);
    const countByOwner = new Map(counts.map((c) => [String(c._id), c.count]));

    // Each workspace's plan in one line: premium / trial / expired / free, with what it has and when it runs out.
    const subs = await Subscription.find({ workspaceId: { $in: ownerIds }, isExtra: { $ne: true }, status: { $in: [...PLAN_STATUSES] } })
      .select('workspaceId status planCode modules seats billingType termMonths trialStart trialEnd currentPeriodEnd cardlessTrial createdAt').sort({ createdAt: -1 }).lean();
    const subByOwner = new Map<string, any>();
    for (const s of subs) {
      const k = String((s as any).workspaceId);
      const cur = subByOwner.get(k);
      const live = (LIVE_PLAN as readonly string[]).includes((s as any).status);
      if (!cur || (live && !(LIVE_PLAN as readonly string[]).includes(cur.status))) subByOwner.set(k, s);
    }
    const planOf = (id: string) => {
      const bucket: PlanBucket = buckets.premium.has(id) ? 'premium' : buckets.trial.has(id) ? 'trial' : buckets.expired.has(id) ? 'expired' : 'free';
      return describePlan(subByOwner.get(id), bucket);
    };

    const workspaces = owners.map((o) => ({
      plan: planOf(String(o._id)),
      id: o._id,
      ownerName: o.name,
      ownerEmail: o.email,
      jobTitle: o.jobTitle,
      phone: o.phone,
      company: o.company,
      isVerified: o.isVerified,
      onboardingComplete: o.onboardingComplete,
      suspended: !!(o as any).suspendedAt,
      suspendedAt: (o as any).suspendedAt || null,
      suspendedReason: (o as any).suspendedReason || '',
      createdAt: (o as any).createdAt,
      teamMemberCount: countByOwner.get(String(o._id)) || 0,
      accountManager: o.accountManagerId || null,
    }));

    res.json({
      workspaces,
      pagination: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) },
      counts: { ...buckets.counts, suspended: await User.countDocuments({ suspendedAt: { $ne: null } }) },
    });
  } catch (err) {
    console.error('[superadmin/workspaces/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}


// GET /api/superadmin/workspaces/:id

export async function getWorkspace(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);

    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({ message: 'Invalid workspace id' });
      return;
    }

    // Never send the password hash or the pending one-time code (even hashed) to the browser.
    const owner = await User.findById(id).select('-password -otp').populate('accountManagerId', 'name designation email phone status description');
    if (!owner) {
      res.status(404).json({ message: 'Workspace not found' });
      return;
    }

    const members = await TeamMember
      .find({ invitedBy: owner._id })
      .select('-tempPassword')
      .populate('role', 'name description')
      .sort({ createdAt: -1 });

    const lastSub: any = await Subscription.findOne({ workspaceId: owner._id, isExtra: { $ne: true }, status: { $in: [...PLAN_STATUSES] } }).sort({ createdAt: -1 }).lean();
    const bucket: PlanBucket = !lastSub ? 'free' : ['active', 'past_due'].includes(lastSub.status) ? 'premium' : lastSub.status === 'trialing' ? 'trial' : 'expired';
    res.json({ owner, members, plan: describePlan(lastSub, bucket) });
  } catch (err) {
    console.error('[superadmin/workspaces/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/superadmin/workspaces/suggest?q=  — up to 8 matches for the search box (owner name, email or company), from 2 characters.
export async function suggestWorkspaces(req: Request, res: Response): Promise<void> {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) { res.json({ suggestions: [] }); return; }
    const rx = new RegExp(escapeRx(q.slice(0, 60)), 'i');
    const rows = await User.find({ $or: [{ name: rx }, { email: rx }, { 'company.name': rx }] })
      .select('name email company suspendedAt').sort({ createdAt: -1 }).limit(8).lean();
    res.json({ suggestions: rows.map((o: any) => ({ id: o._id, name: o.name, email: o.email, company: o.company?.name || '', suspended: !!o.suspendedAt })) });
  } catch (err) {
    console.error('[superadmin/workspaces/suggest]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

const MAX_BULK = 200;
function idsFrom(body: any): { ids: string[]; error?: string } {
  const raw = Array.isArray(body?.ids) ? body.ids.map(String) : [];
  const ids = [...new Set(raw)].filter((x) => mongoose.Types.ObjectId.isValid(x as string)) as string[];
  if (!ids.length) return { ids, error: 'Pick at least one workspace' };
  if (ids.length > MAX_BULK) return { ids, error: `Pick at most ${MAX_BULK} workspaces at a time` };
  return { ids };
}

// POST /api/superadmin/workspaces/suspend  { ids: [], reason? } — locks the owner and every member of each workspace.
export async function suspendWorkspaces(req: Request, res: Response): Promise<void> {
  try {
    const { ids, error } = idsFrom(req.body);
    if (error) { res.status(400).json({ message: error }); return; }
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    const by = String((req as any).userId || '');
    const r = await User.updateMany({ _id: { $in: ids }, suspendedAt: null }, { $set: { suspendedAt: new Date(), suspendedReason: reason, suspendedBy: by } });
    forgetSuspension();
    res.json({ suspended: r.modifiedCount, requested: ids.length });
  } catch (err) {
    console.error('[superadmin/workspaces/suspend]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/superadmin/workspaces/restore  { ids: [] } — roll back: everyone can sign in again, nothing was deleted.
export async function restoreWorkspaces(req: Request, res: Response): Promise<void> {
  try {
    const { ids, error } = idsFrom(req.body);
    if (error) { res.status(400).json({ message: error }); return; }
    const r = await User.updateMany({ _id: { $in: ids }, suspendedAt: { $ne: null } }, { $set: { suspendedAt: null, suspendedReason: '', suspendedBy: '' } });
    forgetSuspension();
    res.json({ restored: r.modifiedCount, requested: ids.length });
  } catch (err) {
    console.error('[superadmin/workspaces/restore]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
