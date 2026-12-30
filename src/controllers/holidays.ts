import { Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import Holiday from '../models/Holiday';
import { istDateKey, istWeekday, istYearMonth, startOfISTDay } from '../utils/istDate';
import { holidayDateFromKey, isValidDateKey, reconcileLeaveForHoliday, cancelFlexiLeave, LeaveReconcileResult } from '../services/holidayService';

// ─── Holidays ───────────────────────────────────────────────────────────────
//   GET    /api/holidays?year=2026 | ?from=YYYY-MM-DD&to=YYYY-MM-DD   any signed-in workspace user
//   POST   /api/holidays            { date, name, type?: gazetted|flexi, description? }       owner / Admin
//   PUT    /api/holidays/:id        { date?, name?, description? }     owner / Admin
//   DELETE /api/holidays/:id                                           owner / Admin
// A holiday is not a working day: leave on it is not deducted, nobody is marked
// absent, payroll doesn't count it. Creating / editing / deleting also
// reconciles existing leave requests (see services/holidayService.ts).

const NAME_MAX = 100;
const DESC_MAX = 300;
const TYPES = ['gazetted', 'flexi'];

function shape(h: any) {
  return {
    _id: h._id,
    date: h.dateKey,
    weekday: istWeekday(h.date),
    name: h.name,
    type: h.type === 'flexi' ? 'flexi' : 'gazetted',
    description: h.description || '',
  };
}

function actorOf(req: Request) {
  return {
    id: (req as any).userId,
    model: ((req as any).accountType === 'member' ? 'TeamMember' : 'User') as 'User' | 'TeamMember',
  };
}

function noLeaveChange(): LeaveReconcileResult { return { adjusted: 0, cancelled: 0, refundedDays: 0 }; }

// ─── LIST ───────────────────────────────────────────────────────────────────
export async function listHolidays(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    if (!workspaceId) { res.status(403).json({ message: 'Workspace access required' }); return; }

    const { year, from, to } = req.query as Record<string, string | undefined>;
    let start: Date, end: Date;
    if (from || to) {
      if (!isValidDateKey(from) || !isValidDateKey(to)) {
        res.status(400).json({ message: '"from" and "to" must both be YYYY-MM-DD' });
        return;
      }
      start = holidayDateFromKey(from);
      end = holidayDateFromKey(to);
      if (end < start) { res.status(400).json({ message: '"to" must be on or after "from"' }); return; }
    } else {
      const y = year ? Number(year) : istYearMonth(new Date()).year;
      if (!Number.isInteger(y) || y < 2000 || y > 2100) { res.status(400).json({ message: 'year must be a 4-digit year' }); return; }
      start = holidayDateFromKey(`${y}-01-01`);
      end = holidayDateFromKey(`${y}-12-31`);
    }

    const rows = await Holiday.find({ workspaceId, isDeleted: { $ne: true }, date: { $gte: start, $lte: end } })
      .sort({ date: 1 }).lean();
    res.json({ holidays: rows.map(shape) });
  } catch (err) {
    console.error('[holidays/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── CREATE ─────────────────────────────────────────────────────────────────
export async function createHoliday(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { date, name, description, type = 'gazetted' } = req.body || {};

    if (!TYPES.includes(type)) { res.status(400).json({ message: 'type must be gazetted or flexi' }); return; }
    if (!isValidDateKey(date)) { res.status(400).json({ message: 'date is required as a valid YYYY-MM-DD' }); return; }
    const cleanName = String(name ?? '').trim();
    if (!cleanName) { res.status(400).json({ message: 'name is required' }); return; }
    if (cleanName.length > NAME_MAX) { res.status(400).json({ message: `name must be ${NAME_MAX} characters or fewer` }); return; }
    if (description != null && String(description).length > DESC_MAX) {
      res.status(400).json({ message: `description must be ${DESC_MAX} characters or fewer` });
      return;
    }

    const actor = actorOf(req);
    const holiday = await Holiday.create({
      workspaceId,
      date: holidayDateFromKey(date),
      dateKey: date,
      name: cleanName,
      type,
      description: description ? String(description).trim() : '',
      createdBy: actor.id,
      createdByModel: actor.model,
    });

    let leaveAdjustments = noLeaveChange();
    try {
      if (type === 'gazetted') leaveAdjustments = await reconcileLeaveForHoliday({
        workspaceId: String(workspaceId), dateKey: date, holidayName: cleanName, mode: 'added', actorId: String(actor.id),
      });
    } catch (err) {
      // The holiday itself is saved and durable — don't report that as a failure.
      console.error('[holidays/create] leave reconcile failed (holiday saved):', err);
    }
    res.status(201).json({ message: 'Holiday added', holiday: shape(holiday), leaveAdjustments });
  } catch (err: any) {
    if (err.code === 11000) { res.status(409).json({ message: 'A holiday is already set for this date' }); return; }
    console.error('[holidays/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── UPDATE ─────────────────────────────────────────────────────────────────
export async function updateHoliday(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const id = String(req.params.id);
    if (!isValidObjectId(id)) { res.status(404).json({ message: 'Holiday not found' }); return; }
    const { date, name, description, type } = req.body || {};
    if (type !== undefined && !TYPES.includes(type)) { res.status(400).json({ message: 'type must be gazetted or flexi' }); return; }

    const existing = await Holiday.findOne({ _id: id, workspaceId, isDeleted: { $ne: true } });
    if (!existing) { res.status(404).json({ message: 'Holiday not found' }); return; }
    const oldKey = existing.dateKey;
    const oldType = existing.type === 'flexi' ? 'flexi' : 'gazetted';

    if (date !== undefined) {
      if (!isValidDateKey(date)) { res.status(400).json({ message: 'date must be a valid YYYY-MM-DD' }); return; }
      existing.date = holidayDateFromKey(date);
      existing.dateKey = date;
    }
    if (name !== undefined) {
      const cleanName = String(name ?? '').trim();
      if (!cleanName) { res.status(400).json({ message: 'name cannot be empty' }); return; }
      if (cleanName.length > NAME_MAX) { res.status(400).json({ message: `name must be ${NAME_MAX} characters or fewer` }); return; }
      existing.name = cleanName;
    }
    if (description !== undefined) {
      if (String(description ?? '').length > DESC_MAX) {
        res.status(400).json({ message: `description must be ${DESC_MAX} characters or fewer` });
        return;
      }
      existing.description = String(description ?? '').trim();
    }
    if (type !== undefined) existing.type = type;
    await existing.save();

    let leaveAdjustments = noLeaveChange();
    const newType = existing.type === 'flexi' ? 'flexi' : 'gazetted';
    const moved = existing.dateKey !== oldKey;
    if (moved || newType !== oldType) {
      try {
        const base = { workspaceId: String(workspaceId), holidayName: existing.name, actorId: String((req as any).userId) };
        // A day that stops being off makes pending leave recount; a day that becomes off refunds it.
        if (oldType === 'gazetted') await reconcileLeaveForHoliday({ ...base, dateKey: oldKey, mode: 'removed' });
        if (newType === 'gazetted') leaveAdjustments = await reconcileLeaveForHoliday({ ...base, dateKey: existing.dateKey, mode: 'added' });
        // Flexi picks on a date that is no longer offered (turning gazetted is covered just above).
        if (oldType === 'flexi' && (moved || newType !== 'gazetted')) {
          const cancelled = await cancelFlexiLeave({ ...base, dateKey: oldKey });
          if (cancelled.cancelled) leaveAdjustments = cancelled;
        }
      } catch (err) {
        console.error('[holidays/update] leave reconcile failed (holiday saved):', err);
      }
    }
    res.json({ message: 'Holiday updated', holiday: shape(existing), leaveAdjustments });
  } catch (err: any) {
    if (err.code === 11000) { res.status(409).json({ message: 'A holiday is already set for this date' }); return; }
    console.error('[holidays/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── DELETE (soft) ──────────────────────────────────────────────────────────
export async function deleteHoliday(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const id = String(req.params.id);
    if (!isValidObjectId(id)) { res.status(404).json({ message: 'Holiday not found' }); return; }

    const holiday = await Holiday.findOneAndUpdate(
      { _id: id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!holiday) { res.status(404).json({ message: 'Holiday not found' }); return; }

    try {
      const base = { workspaceId: String(workspaceId), dateKey: holiday.dateKey, holidayName: holiday.name, actorId: String((req as any).userId) };
      if (holiday.type === 'flexi') await cancelFlexiLeave(base);
      else await reconcileLeaveForHoliday({ ...base, mode: 'removed' });
    } catch (err) {
      console.error('[holidays/delete] leave reconcile failed (holiday removed):', err);
    }
    res.json({ message: 'Holiday deleted' });
  } catch (err) {
    console.error('[holidays/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
