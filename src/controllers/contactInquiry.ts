import { Request, Response } from 'express';
import ContactInquiry, { JOB_ROLES, COMPANY_SIZES, REQUIREMENTS } from '../models/ContactInquiry';

// ─── Public: Submit Inquiry ───────────────────────────────────────────────────
// POST /api/contact-inquiries
// No auth — this is the marketing site's public contact form.
export async function createInquiry(req: Request, res: Response): Promise<void> {
  try {
    const {
      fullName, workEmail, phone, companyName,
      jobRole, companySize, requirements, message,
    } = req.body;

    if (!fullName || !workEmail || !phone || !companyName || !jobRole || !companySize) {
      res.status(400).json({
        message: 'fullName, workEmail, phone, companyName, jobRole and companySize are required',
      });
      return;
    }
    if (!JOB_ROLES.includes(jobRole)) {
      res.status(400).json({ message: `jobRole must be one of: ${JOB_ROLES.join(', ')}` });
      return;
    }
    if (!COMPANY_SIZES.includes(companySize)) {
      res.status(400).json({ message: `companySize must be one of: ${COMPANY_SIZES.join(', ')}` });
      return;
    }
    const reqList = Array.isArray(requirements) ? requirements : [];
    const invalid = reqList.find((r) => !REQUIREMENTS.includes(r));
    if (invalid) {
      res.status(400).json({ message: `requirements must be from: ${REQUIREMENTS.join(', ')}` });
      return;
    }

    const inquiry = await ContactInquiry.create({
      fullName, workEmail, phone, companyName,
      jobRole, companySize,
      requirements: reqList,
      message,
    });

    res.status(201).json({ message: 'Inquiry submitted', id: inquiry._id });
  } catch (err) {
    console.error('[contact-inquiry/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SuperAdmin: List Inquiries ───────────────────────────────────────────────
// GET /api/contact-inquiries/admin?jobRole=&companySize=&search=&page=&limit=
export async function adminListInquiries(req: Request, res: Response): Promise<void> {
  try {
    const { jobRole, companySize, search, page = '1', limit = '20' } = req.query;

    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    if (jobRole) filter.jobRole = jobRole;
    if (companySize) filter.companySize = companySize;
    if (search) {
      const rx = new RegExp(String(search), 'i');
      filter.$or = [{ fullName: rx }, { workEmail: rx }, { companyName: rx }];
    }

    const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(String(limit), 10) || 20));

    const [inquiries, total] = await Promise.all([
      ContactInquiry.find(filter)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum),
      ContactInquiry.countDocuments(filter),
    ]);

    res.json({
      inquiries,
      pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 },
    });
  } catch (err) {
    console.error('[contact-inquiry/admin/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SuperAdmin: Get Single Inquiry ───────────────────────────────────────────
// GET /api/contact-inquiries/admin/:id
// Marks it read on open, same pattern as support tickets / hire services.
export async function adminGetInquiry(req: Request, res: Response): Promise<void> {
  try {
    const inquiry = await ContactInquiry.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!inquiry) {
      res.status(404).json({ message: 'Inquiry not found' });
      return;
    }
    if (!inquiry.isRead) {
      inquiry.isRead = true;
      await inquiry.save();
    }
    res.json({ inquiry });
  } catch (err) {
    console.error('[contact-inquiry/admin/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SuperAdmin: Delete Inquiry ───────────────────────────────────────────────
// DELETE /api/contact-inquiries/admin/:id
export async function adminDeleteInquiry(req: Request, res: Response): Promise<void> {
  try {
    const inquiry = await ContactInquiry.findOneAndUpdate(
      { _id: req.params.id, isDeleted: { $ne: true } },
      { $set: { isDeleted: true } },
      { returnDocument: 'after' }
    );
    if (!inquiry) {
      res.status(404).json({ message: 'Inquiry not found' });
      return;
    }
    res.json({ message: 'Inquiry deleted' });
  } catch (err) {
    console.error('[contact-inquiry/admin/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SuperAdmin: Unread Count ─────────────────────────────────────────────────
// GET /api/contact-inquiries/admin/unread-count
export async function adminGetUnreadCount(req: Request, res: Response): Promise<void> {
  try {
    const count = await ContactInquiry.countDocuments({ isRead: false, isDeleted: { $ne: true } });
    res.json({ count });
  } catch (err) {
    console.error('[contact-inquiry/admin/unread-count]', err);
    res.status(500).json({ message: 'Server error' });
  }
}