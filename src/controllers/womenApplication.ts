import { Request, Response } from 'express';
import WomenApplication, {
  IWomenApplication, WOMEN_INDUSTRIES, WOMEN_ROLES, WOMEN_TEAM_SIZES, WOMEN_START_MIN, WOMEN_START_MAX, WOMEN_PROGRAM,
} from '../models/WomenApplication';

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Optional URL field: empty is fine, otherwise it must be an http(s) link. */
function validUrl(v: string): boolean {
  if (!v) return true;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** True for a real calendar date written as YYYY-MM-DD. */
function isRealDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

// ─── Public: Submit Application ───────────────────────────────────────────────
// POST /api/women-applications
// No auth — this is the marketing site's Women Entrepreneurs program form.
export async function createApplication(req: Request, res: Response): Promise<void> {
  try {
    const b = req.body || {};
    const data = {
      fullName: str(b.fullName), email: str(b.email).toLowerCase(), phone: str(b.phone), city: str(b.city),
      businessName: str(b.businessName), industry: str(b.industry), role: str(b.role), startDate: str(b.startDate),
      website: str(b.website), teamSize: str(b.teamSize), description: str(b.description),
      challenge: str(b.challenge), social: str(b.social),
    };

    const required: (keyof typeof data)[] = [
      'fullName', 'email', 'phone', 'city', 'businessName', 'industry', 'role', 'startDate', 'teamSize', 'description', 'challenge',
    ];
    const missing = required.filter((k) => !data[k]);
    if (missing.length) {
      res.status(400).json({ message: `Missing required fields: ${missing.join(', ')}` });
      return;
    }
    if (b.consent !== true && b.consent !== 'true' && b.consent !== 'on') {
      res.status(400).json({ message: 'Please confirm the consent statement to apply' });
      return;
    }
    if (!EMAIL_RX.test(data.email)) {
      res.status(400).json({ message: 'Please enter a valid email address' });
      return;
    }
    if (data.phone.replace(/\D/g, '').length < 7) {
      res.status(400).json({ message: 'Please enter a valid phone number' });
      return;
    }
    if (!(WOMEN_INDUSTRIES as readonly string[]).includes(data.industry)) {
      res.status(400).json({ message: `industry must be one of: ${WOMEN_INDUSTRIES.join(', ')}` });
      return;
    }
    if (!(WOMEN_ROLES as readonly string[]).includes(data.role)) {
      res.status(400).json({ message: `role must be one of: ${WOMEN_ROLES.join(', ')}` });
      return;
    }
    if (!(WOMEN_TEAM_SIZES as readonly string[]).includes(data.teamSize)) {
      res.status(400).json({ message: `teamSize must be one of: ${WOMEN_TEAM_SIZES.join(', ')}` });
      return;
    }
    if (!isRealDate(data.startDate)) {
      res.status(400).json({ message: 'startDate must be a valid date (YYYY-MM-DD)' });
      return;
    }
    if (data.startDate < WOMEN_START_MIN || data.startDate > WOMEN_START_MAX) {
      res.status(400).json({ message: 'This program is for businesses started in 2026' });
      return;
    }
    if (!validUrl(data.website) || !validUrl(data.social)) {
      res.status(400).json({ message: 'Website and profile links must start with http:// or https://' });
      return;
    }

    // Same person re-submitting (double click, retry): keep one record per email for the program.
    const existing = await WomenApplication.findOne({ program: WOMEN_PROGRAM, email: data.email, isDeleted: { $ne: true } }).select('_id');
    if (existing) {
      res.status(409).json({ message: 'An application with this email has already been received.' });
      return;
    }

    // Enum membership was verified above, so the plain strings are safe to store.
    const application = await WomenApplication.create({ ...data, consent: true, program: WOMEN_PROGRAM } as unknown as Partial<IWomenApplication>);
    res.status(201).json({ message: 'Application submitted', id: application._id });
  } catch (err: any) {
    if (err?.name === 'ValidationError') {
      res.status(400).json({ message: 'Some answers are too long or invalid. Please review the form.' });
      return;
    }
    console.error('[women-application/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: List Applications ─────────────────────────────────────────────────
// GET /api/women-applications/admin?search=&industry=&role=&teamSize=&isRead=&from=&to=&page=&limit=
export async function adminListApplications(req: Request, res: Response): Promise<void> {
  try {
    const { search, industry, role, teamSize, isRead, from, to, page = '1', limit = '20' } = req.query;

    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    if (typeof industry === 'string' && industry) filter.industry = industry;
    if (typeof role === 'string' && role) filter.role = role;
    if (typeof teamSize === 'string' && teamSize) filter.teamSize = teamSize;
    if (isRead === 'true') filter.isRead = true;
    if (isRead === 'false') filter.isRead = false;

    // Submitted-date range (inclusive, whole days).
    const range: Record<string, Date> = {};
    if (typeof from === 'string' && isRealDate(from)) range.$gte = new Date(`${from}T00:00:00.000Z`);
    if (typeof to === 'string' && isRealDate(to)) range.$lte = new Date(`${to}T23:59:59.999Z`);
    if (Object.keys(range).length) filter.createdAt = range;

    if (typeof search === 'string' && search.trim()) {
      const rx = new RegExp(escapeRegex(search.trim().slice(0, 100)), 'i');
      filter.$or = [{ fullName: rx }, { email: rx }, { phone: rx }, { businessName: rx }, { city: rx }];
    }

    const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(String(limit), 10) || 20));

    const [applications, total] = await Promise.all([
      WomenApplication.find(filter)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum),
      WomenApplication.countDocuments(filter),
    ]);

    res.json({
      applications,
      pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 },
    });
  } catch (err) {
    console.error('[women-application/admin/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: Get Single Application ────────────────────────────────────────────
// GET /api/women-applications/admin/:id — marks it read on open.
export async function adminGetApplication(req: Request, res: Response): Promise<void> {
  try {
    const application = await WomenApplication.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!application) {
      res.status(404).json({ message: 'Application not found' });
      return;
    }
    if (!application.isRead) {
      application.isRead = true;
      await application.save();
    }
    res.json({ application });
  } catch (err) {
    console.error('[women-application/admin/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: Delete Application ────────────────────────────────────────────────
// DELETE /api/women-applications/admin/:id (soft delete)
export async function adminDeleteApplication(req: Request, res: Response): Promise<void> {
  try {
    const application = await WomenApplication.findOneAndUpdate(
      { _id: req.params.id, isDeleted: { $ne: true } },
      { $set: { isDeleted: true } },
      { returnDocument: 'after' }
    );
    if (!application) {
      res.status(404).json({ message: 'Application not found' });
      return;
    }
    res.json({ message: 'Application deleted' });
  } catch (err) {
    console.error('[women-application/admin/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: Unread Count ──────────────────────────────────────────────────────
// GET /api/women-applications/admin/unread-count
export async function adminGetUnreadCount(_req: Request, res: Response): Promise<void> {
  try {
    const count = await WomenApplication.countDocuments({ isRead: false, isDeleted: { $ne: true } });
    res.json({ count });
  } catch (err) {
    console.error('[women-application/admin/unread-count]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
