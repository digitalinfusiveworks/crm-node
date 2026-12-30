import { Request, Response } from 'express';
import DemoRequest, { JOB_ROLES, COMPANY_SIZES, DEMO_INTERESTS } from '../models/DemoRequest';

// ─── Slot rules ─────────────────────────────────────────────────────────────
// Mon–Sat, 10:00 AM – 6:00 PM, 45-minute slots. Sunday is fully closed.
// Bookable range: today .. today + 3 months.

const SLOT_MINUTES = 45;
const DAY_START_MIN = 10 * 60;  // 10:00 AM
const DAY_END_MIN = 18 * 60;    // 6:00 PM
const BOOKING_WINDOW_MONTHS = 3;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function toDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function minutesToLabel(mins: number): string {
  let h = Math.floor(mins / 60);
  const m = mins % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${pad(m)} ${ampm}`;
}

function minutesTo24(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${pad(h)}:${pad(m)}`;
}

/** Parses a "YYYY-MM-DD" string as a local calendar date (no timezone drift). */
function parseDateKey(dateStr: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return null;
  const [, y, mo, d] = m;
  const date = new Date(Number(y), Number(mo) - 1, Number(d));
  if (
    date.getFullYear() !== Number(y) ||
    date.getMonth() !== Number(mo) - 1 ||
    date.getDate() !== Number(d)
  ) {
    return null;
  }
  return date;
}

function isWithinBookingWindow(date: Date): boolean {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const max = new Date(today);
  max.setMonth(max.getMonth() + BOOKING_WINDOW_MONTHS);
  return date.getTime() >= today.getTime() && date.getTime() <= max.getTime();
}

/** Generates every 45-min slot for a day; empty on Sundays or out-of-range dates. */
function generateDaySlots(date: Date): { slotKey: string; label: string; startMinutes: number }[] {
  if (date.getDay() === 0) return []; // Sunday — closed
  if (!isWithinBookingWindow(date)) return [];

  const slots: { slotKey: string; label: string; startMinutes: number }[] = [];
  for (let start = DAY_START_MIN; start + SLOT_MINUTES <= DAY_END_MIN; start += SLOT_MINUTES) {
    const end = start + SLOT_MINUTES;
    slots.push({
      slotKey: `${minutesTo24(start)}-${minutesTo24(end)}`,
      label: `${minutesToLabel(start)} – ${minutesToLabel(end)}`,
      startMinutes: start,
    });
  }
  return slots;
}

// ─── Public: Available slots for a given date ────────────────────────────────
// GET /api/demo-requests/slots?date=YYYY-MM-DD
export async function getAvailableSlots(req: Request, res: Response): Promise<void> {
  try {
    const dateStr = String(req.query.date || '');
    const date = parseDateKey(dateStr);
    if (!date) {
      res.status(400).json({ message: 'date must be in YYYY-MM-DD format' });
      return;
    }

    const allSlots = generateDaySlots(date);

    if (allSlots.length === 0) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const reason =
        date.getDay() === 0
          ? 'closed'
          : date.getTime() < today.getTime()
          ? 'past'
          : 'out-of-range';
      res.json({ date: dateStr, closed: true, reason, slots: [] });
      return;
    }

    const booked = await DemoRequest.find({ date: dateStr, isDeleted: { $ne: true } }).select('slotKey');
    const bookedKeys = new Set(booked.map((b) => b.slotKey));

    // If the date is today, drop slots that have already started.
    const now = new Date();
    const isToday = toDateKey(now) === dateStr;
    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    const slots = allSlots
      .filter((s) => !isToday || s.startMinutes > nowMinutes)
      .map((s) => ({
        slotKey: s.slotKey,
        label: s.label,
        available: !bookedKeys.has(s.slotKey),
      }));

    res.json({ date: dateStr, closed: false, slots });
  } catch (err) {
    console.error('[demo-requests/slots]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Public: Submit a demo request ────────────────────────────────────────────
// POST /api/demo-requests
export async function createDemoRequest(req: Request, res: Response): Promise<void> {
  try {
    const {
      fullName, workEmail, phone, companyName,
      jobRole, companySize, interests, currentSystem, message,
      date, slotKey,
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
    const interestList = Array.isArray(interests) ? interests : [];
    const invalidInterest = interestList.find((r) => !DEMO_INTERESTS.includes(r));
    if (invalidInterest) {
      res.status(400).json({ message: `interests must be from: ${DEMO_INTERESTS.join(', ')}` });
      return;
    }

    const parsedDate = parseDateKey(date);
    if (!parsedDate) {
      res.status(400).json({ message: 'date must be in YYYY-MM-DD format' });
      return;
    }

    const daySlots = generateDaySlots(parsedDate);
    const matchedSlot = daySlots.find((s) => s.slotKey === slotKey);
    if (!matchedSlot) {
      res.status(400).json({ message: 'That date/time is not a valid demo slot' });
      return;
    }

    try {
      const demoRequest = await DemoRequest.create({
        fullName, workEmail, phone, companyName,
        jobRole, companySize,
        interests: interestList,
        currentSystem, message,
        date, slotKey,
        slotLabel: matchedSlot.label,
      });
      res.status(201).json({
        message: 'Demo booked',
        id: demoRequest._id,
        date: demoRequest.date,
        slotLabel: demoRequest.slotLabel,
      });
    } catch (err: any) {
      // Duplicate key on {date, slotKey} — someone else grabbed this slot
      // between the availability check and this insert.
      if (err.code === 11000) {
        res.status(409).json({ message: 'That slot was just booked by someone else — please pick another.' });
        return;
      }
      throw err;
    }
  } catch (err) {
    console.error('[demo-requests/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SuperAdmin: List Requests ────────────────────────────────────────────────
// GET /api/demo-requests/admin?jobRole=&companySize=&search=&page=&limit=
export async function adminListDemoRequests(req: Request, res: Response): Promise<void> {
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

    const [requests, total] = await Promise.all([
      DemoRequest.find(filter)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum),
      DemoRequest.countDocuments(filter),
    ]);

    res.json({
      requests,
      pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 },
    });
  } catch (err) {
    console.error('[demo-requests/admin/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SuperAdmin: Get Single Request ───────────────────────────────────────────
// GET /api/demo-requests/admin/:id
export async function adminGetDemoRequest(req: Request, res: Response): Promise<void> {
  try {
    const request = await DemoRequest.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!request) {
      res.status(404).json({ message: 'Demo request not found' });
      return;
    }
    if (!request.isRead) {
      request.isRead = true;
      await request.save();
    }
    res.json({ request });
  } catch (err) {
    console.error('[demo-requests/admin/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SuperAdmin: Delete Request ───────────────────────────────────────────────
// DELETE /api/demo-requests/admin/:id
// Soft-delete — this also frees the slot up again (the uniqueness guard only
// applies to isDeleted: false requests).
export async function adminDeleteDemoRequest(req: Request, res: Response): Promise<void> {
  try {
    const request = await DemoRequest.findOneAndUpdate(
      { _id: req.params.id, isDeleted: { $ne: true } },
      { $set: { isDeleted: true } },
      { returnDocument: 'after' }
    );
    if (!request) {
      res.status(404).json({ message: 'Demo request not found' });
      return;
    }
    res.json({ message: 'Demo request deleted' });
  } catch (err) {
    console.error('[demo-requests/admin/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SuperAdmin: Unread Count ─────────────────────────────────────────────────
// GET /api/demo-requests/admin/unread-count
export async function adminGetUnreadCount(req: Request, res: Response): Promise<void> {
  try {
    const count = await DemoRequest.countDocuments({ isRead: false, isDeleted: { $ne: true } });
    res.json({ count });
  } catch (err) {
    console.error('[demo-requests/admin/unread-count]', err);
    res.status(500).json({ message: 'Server error' });
  }
}