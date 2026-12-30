import { Request, Response } from 'express';
import Lead from '../models/Lead';
import Deal from '../models/Deal';
import Watch from '../models/Watch';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { getLeadAccessFilter, resolveOwnerName } from './leads';
import { getDealAccessFilter } from './deals';
import { applyFollowUp, creatorFromActivity } from '../utils/followUpSchedule';

export { creatorFromActivity };
import { startOfISTDay, endOfISTDay } from '../utils/istDate';
import { sendErrorResponse } from '../utils/errorResponse';

// ─── Feature #34 — Lead / Deal Follow-up Manager ───────────────────────────
// Distinct from jobs/followUpReminders.ts (generic 24h-inactivity nudge).
// This is a *scheduled* follow-up date a user explicitly picks, bucketed
// into Overdue / Today / Upcoming, with its own daily reminder job
// (jobs/scheduledFollowUps.ts).

export type FollowUpModule = 'lead' | 'deal';
export type FollowUpBucket = 'overdue' | 'today' | 'upcoming';

const LEAD_TERMINAL_STATUSES = ['Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted'];
const DEAL_TERMINAL_STAGES = ['won', 'lost'];

function modelFor(module: FollowUpModule) {
  return module === 'lead' ? Lead : Deal;
}

function openRecordFilter(module: FollowUpModule) {
  return module === 'lead'
    ? { status: { $nin: LEAD_TERMINAL_STATUSES } }
    : { stage: { $nin: DEAL_TERMINAL_STAGES } };
}

function linkFor(module: FollowUpModule, id: any) {
  return module === 'lead' ? `/dashboard/leads?openId=${id}` : `/dashboard/deals?openId=${id}`;
}

async function accessFilterFor(req: Request, module: FollowUpModule, workspaceId: string) {
  return module === 'lead' ? getLeadAccessFilter(req, workspaceId) : getDealAccessFilter(req, workspaceId);
}

/** Bucket boundary helper — shared by the list/summary endpoints and the reminder job. */
export function bucketRangeFor(bucket: FollowUpBucket, upcomingDays = 7): { $gte?: Date; $lte?: Date; $lt?: Date } {
  const todayStart = startOfISTDay();
  const todayEnd = endOfISTDay();

  if (bucket === 'overdue') return { $lt: todayStart };
  if (bucket === 'today') return { $gte: todayStart, $lte: todayEnd };

  // upcoming: strictly after today, through N days ahead (inclusive)
  const upcomingEnd = endOfISTDay(new Date(todayStart.getTime() + upcomingDays * 24 * 60 * 60 * 1000));
  return { $gte: new Date(todayEnd.getTime() + 1), $lte: upcomingEnd };
}

function withCreator(record: any) {
  if (!record.followUpDate || record.followUpCreatedByName) return record;
  return { ...record, followUpCreatedByName: creatorFromActivity(record.activity) };
}

// ─── Set / reschedule / clear a follow-up date ─────────────────────────────
// PATCH /api/leads/:id/follow-up   body: { followUpDate: ISOString | null }
// PATCH /api/deals/:id/follow-up   body: { followUpDate: ISOString | null }

export function setFollowUp(module: FollowUpModule) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const Model = modelFor(module) as any;
      const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
      const { followUpDate } = req.body as { followUpDate?: string | null };

      const accessFilter = await accessFilterFor(req, module, String(workspaceId));
      const record = await Model.findOne({ _id: req.params.id, ...accessFilter, isDeleted: false });
      if (!record) {
        res.status(404).json({ message: `${module === 'lead' ? 'Lead' : 'Deal'} not found` });
        return;
      }

      const actorId = (req as any).userId ?? workspaceId;
      const accountType = (req as any).accountType;
      const actorInfo = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
      const actorName = actorInfo?.name || 'Someone';

      const parsedDate = followUpDate ? new Date(followUpDate) : null;
      if (followUpDate && Number.isNaN(parsedDate?.getTime())) {
        res.status(400).json({ message: 'Invalid followUpDate' });
        return;
      }

      applyFollowUp(record, parsedDate, { id: actorId, type: accountType, name: actorName });

      await record.save();
      res.json({ message: 'Follow-up updated', [module]: record });
    } catch (err: any) {
      sendErrorResponse(res, err, `[followUps/set-${module}]`);
    }
  };
}

// ─── List records in a bucket ──────────────────────────────────────────────
// GET /api/leads/follow-ups?bucket=today|overdue|upcoming&days=7&page=&limit=
// GET /api/deals/follow-ups?bucket=today|overdue|upcoming&days=7&page=&limit=

export function listFollowUps(module: FollowUpModule) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const Model = modelFor(module) as any;
      const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
      const {
        bucket = 'today',
        days = '7',
        page = '1',
        limit = '50',
      } = req.query as Record<string, string | undefined>;

      if (!['overdue', 'today', 'upcoming'].includes(bucket)) {
        res.status(400).json({ message: "bucket must be one of: overdue, today, upcoming" });
        return;
      }

      const accessFilter = await accessFilterFor(req, module, String(workspaceId));
      const range = bucketRangeFor(bucket as FollowUpBucket, Number(days) || 7);

      const filter = {
        ...accessFilter,
        ...openRecordFilter(module),
        isDeleted: false,
        isSpam: false,
        followUpDate: range,
      };

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

      const [items, total] = await Promise.all([
        Model.find(filter)
          .sort({ followUpDate: 1 })
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum)
          .lean(),
        Model.countDocuments(filter),
      ]);

      res.json({ bucket, items: items.map(withCreator), total, page: pageNum, limit: limitNum });
    } catch (err: any) {
      sendErrorResponse(res, err, `[followUps/list-${module}]`);
    }
  };
}

// ─── Records someone is following ──────────────────────────────────────────
// GET /api/leads/follow-ups/following
// GET /api/deals/follow-ups/following
// Only records the caller can already see; each carries the names of the people following it.

export function listFollowing(module: FollowUpModule) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const Model = modelFor(module) as any;
      const workspaceId = (req as any).workspaceId ?? (req as any).userId;
      const accessFilter = await accessFilterFor(req, module, String(workspaceId));

      const watches = await Watch.find({ workspaceId, module }).select('userId entityId').lean();
      const records = await Model.find({
        ...accessFilter,
        _id: { $in: watches.map((w) => w.entityId) },
        isDeleted: false,
        isSpam: false,
      })
        .sort({ updatedAt: -1 })
        .limit(200)
        .lean();

      const userIds = watches.map((w) => w.userId);
      const [owners, members] = await Promise.all([
        User.find({ _id: { $in: userIds } }).select('name').lean(),
        TeamMember.find({ _id: { $in: userIds } }).select('name').lean(),
      ]);
      const names = new Map<string, string>([...owners, ...members].map((p: any) => [String(p._id), p.name]));

      const items = records.map((record: any) => ({
        ...withCreator(record),
        followers: watches
          .filter((w) => String(w.entityId) === String(record._id))
          .map((w) => names.get(String(w.userId)))
          .filter(Boolean),
      }));

      res.json({ items, total: items.length });
    } catch (err: any) {
      sendErrorResponse(res, err, `[followUps/following-${module}]`);
    }
  };
}

// ─── Summary counts for a dashboard widget ─────────────────────────────────
// GET /api/leads/follow-ups/summary?days=7
// GET /api/deals/follow-ups/summary?days=7

export function followUpSummary(module: FollowUpModule) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const Model = modelFor(module) as any;
      const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
      const days = Number((req.query as any).days) || 7;

      const accessFilter = await accessFilterFor(req, module, String(workspaceId));
      const baseFilter = { ...accessFilter, ...openRecordFilter(module), isDeleted: false, isSpam: false };

      const [overdue, today, upcoming] = await Promise.all([
        Model.countDocuments({ ...baseFilter, followUpDate: bucketRangeFor('overdue') }),
        Model.countDocuments({ ...baseFilter, followUpDate: bucketRangeFor('today') }),
        Model.countDocuments({ ...baseFilter, followUpDate: bucketRangeFor('upcoming', days) }),
      ]);

      res.json({ overdue, today, upcoming });
    } catch (err: any) {
      sendErrorResponse(res, err, `[followUps/summary-${module}]`);
    }
  };
}

export { linkFor as followUpLinkFor };
