import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Notification from '../models/Notification';
import NotificationRead from '../models/NotificationRead';
import { WatchModule } from '../models/Watch';
import { watchRecord, unwatchRecord, isWatching } from '../services/notificationService';
import { startOfISTDay, endOfISTDay } from '../utils/istDate';

const WATCH_MODULES: WatchModule[] = ['lead', 'deal', 'supportTicket', 'leaveRequest', 'attendanceCorrection', 'form', 'wfhRequest', 'project', 'task'];

// Every value `meta.module` is ever stamped with across the codebase (see
// services/notificationService.ts callers), plus the synthetic 'general'
// bucket for notifications that don't carry a module at all — push sends,
// policy broadcasts, and team/role/shift changes (see CLAUDE.md /
// notification-system-design memory for the full recipient-rule list).
const NOTIFICATION_MODULE_VALUES = [
  'lead', 'deal', 'supportTicket', 'leaveRequest', 'attendanceCorrection',
  'wfhRequest', 'form', 'appointmentForm', 'accountManager',
  'project', 'task', 'emailCredits', 'popupForm',
  'performance', 'general',
] as const;
type NotificationModuleFilter = typeof NOTIFICATION_MODULE_VALUES[number];

function isNotificationModuleFilter(m: string): m is NotificationModuleFilter {
  return (NOTIFICATION_MODULE_VALUES as readonly string[]).includes(m);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function currentUser(req: Request) {
  return {
    userId: new mongoose.Types.ObjectId(String((req as any).userId)),
    workspaceId: (req as any).workspaceId ? new mongoose.Types.ObjectId(String((req as any).workspaceId)) : undefined,
  };
}

/** Every Notification doc that could possibly be relevant to this user. */
function recipientMatch(userId: mongoose.Types.ObjectId, workspaceId?: mongoose.Types.ObjectId) {
  const or: Record<string, any>[] = [
    { recipientType: 'user', recipientIds: userId },
    { recipientType: 'explicit-list', recipientIds: userId },
    { recipientType: 'broadcast-all' },
  ];
  if (workspaceId) {
    or.push({ recipientType: 'workspace-all', workspaceId });
    or.push({ recipientType: 'selected-workspaces', targetWorkspaceIds: workspaceId });
  }
  return { $or: or };
}

// ─── LIST (paginated feed, with filters) ────────────────────────────────────────
// Filters: modules (meta.module, comma-separated, or 'general' for the
// module-less notifications — push/policy/team-role-shift), from/to (createdAt,
// IST calendar-day inclusive, same YYYY-MM-DD convention as attendance.ts),
// status ('read' | 'unread'), search (case-insensitive substring on title/message).
// status needs per-user read state, so the whole query runs as one aggregation
// (the same $lookup-against-NotificationRead shape as getUnreadCount/markAllRead
// below) rather than the plain find() this used before — that also lets
// pagination and the total count share one $facet instead of two round trips.
export async function listNotifications(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = currentUser(req);
    const page = Math.max(1, parseInt(String(req.query.page ?? '1')));
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '30'))));

    const andConditions: Record<string, any>[] = [recipientMatch(userId, workspaceId)];

    // ── modules filter ──
    const modulesParam = String(req.query.modules ?? req.query.module ?? '').trim();
    if (modulesParam) {
      const requested = modulesParam.split(',').map((m) => m.trim()).filter(Boolean);
      const invalid = requested.filter((m) => !isNotificationModuleFilter(m));
      if (invalid.length) {
        res.status(400).json({
          message: `Invalid module(s): ${invalid.join(', ')}. Valid values: ${NOTIFICATION_MODULE_VALUES.join(', ')}`,
        });
        return;
      }
      const named = requested.filter((m) => m !== 'general');
      const moduleOr: Record<string, any>[] = [];
      if (named.length) moduleOr.push({ 'meta.module': { $in: named } });
      if (requested.includes('general')) {
        moduleOr.push({ 'meta.module': null }, { 'meta.module': { $exists: false } });
      }
      andConditions.push({ $or: moduleOr });
    }

    // ── date range filter (createdAt) ──
    const fromStr = req.query.from ? String(req.query.from) : undefined;
    const toStr = req.query.to ? String(req.query.to) : undefined;
    if (fromStr || toStr) {
      const createdAt: Record<string, Date> = {};
      if (fromStr) {
        const raw = new Date(fromStr);
        if (isNaN(raw.getTime())) { res.status(400).json({ message: 'Invalid "from" date, expected YYYY-MM-DD' }); return; }
        createdAt.$gte = startOfISTDay(raw);
      }
      if (toStr) {
        const raw = new Date(toStr);
        if (isNaN(raw.getTime())) { res.status(400).json({ message: 'Invalid "to" date, expected YYYY-MM-DD' }); return; }
        createdAt.$lte = endOfISTDay(raw);
      }
      if (createdAt.$gte && createdAt.$lte && createdAt.$gte > createdAt.$lte) {
        res.status(400).json({ message: '"to" date must be on or after "from" date' });
        return;
      }
      andConditions.push({ createdAt });
    }

    // ── search filter (title or message, case-insensitive substring) ──
    const search = req.query.search ? String(req.query.search).trim() : '';
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      andConditions.push({ $or: [{ title: regex }, { message: regex }] });
    }

    // ── read/unread filter ──
    const status = req.query.status ? String(req.query.status).trim().toLowerCase() : undefined;
    if (status && status !== 'read' && status !== 'unread') {
      res.status(400).json({ message: 'status must be "read" or "unread"' });
      return;
    }

    const matchFilter = andConditions.length === 1 ? andConditions[0] : { $and: andConditions };

    const pipeline: any[] = [
      { $match: matchFilter },
      {
        $lookup: {
          from: NotificationRead.collection.name,
          let: { nid: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$notificationId', '$$nid'] },
                    { $eq: ['$userId', userId] },
                  ],
                },
              },
            },
          ],
          as: 'reads',
        },
      },
      { $addFields: { read: { $gt: [{ $size: '$reads' }, 0] } } },
    ];
    if (status === 'read') pipeline.push({ $match: { read: true } });
    if (status === 'unread') pipeline.push({ $match: { read: false } });

    pipeline.push({
      $facet: {
        metadata: [{ $count: 'total' }],
        data: [
          { $sort: { createdAt: -1 } },
          { $skip: (page - 1) * limit },
          { $limit: limit },
          { $project: { reads: 0 } },
        ],
      },
    });

    const result = await Notification.aggregate(pipeline);
    const total = result[0]?.metadata?.[0]?.total ?? 0;
    const notifications = result[0]?.data ?? [];

    res.json({ total, page, limit, notifications });
  } catch (err: any) {
    console.error('[notifications/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── UNREAD COUNT ────────────────────────────────────────────────────────────
export async function getUnreadCount(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = currentUser(req);
    const filter = recipientMatch(userId, workspaceId);

    const result = await Notification.aggregate([
      { $match: filter },
      {
        $lookup: {
          from: NotificationRead.collection.name,
          let: { nid: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$notificationId', '$$nid'] },
                    { $eq: ['$userId', userId] },
                  ],
                },
              },
            },
          ],
          as: 'reads',
        },
      },
      { $match: { reads: { $size: 0 } } },
      { $count: 'count' },
    ]);

    res.json({ unreadCount: result[0]?.count ?? 0 });
  } catch (err: any) {
    console.error('[notifications/unread-count]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── MARK ONE READ ───────────────────────────────────────────────────────────
export async function markRead(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = currentUser(req);
    const notification = await Notification.findOne({
      _id: req.params.id,
      ...recipientMatch(userId, workspaceId),
    }).lean();
    if (!notification) { res.status(404).json({ message: 'Notification not found' }); return; }

    await NotificationRead.updateOne(
      { notificationId: notification._id, userId },
      { $setOnInsert: { notificationId: notification._id, userId, readAt: new Date() } },
      { upsert: true }
    );

    res.json({ message: 'Marked as read' });
  } catch (err: any) {
    console.error('[notifications/markRead]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── MARK ALL READ ───────────────────────────────────────────────────────────
export async function markAllRead(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = currentUser(req);
    const filter = recipientMatch(userId, workspaceId);

    const unread = await Notification.aggregate([
      { $match: filter },
      {
        $lookup: {
          from: NotificationRead.collection.name,
          let: { nid: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$notificationId', '$$nid'] },
                    { $eq: ['$userId', userId] },
                  ],
                },
              },
            },
          ],
          as: 'reads',
        },
      },
      { $match: { reads: { $size: 0 } } },
      { $project: { _id: 1 } },
      { $limit: 1000 },
    ]);

    if (unread.length === 0) { res.json({ message: 'Nothing to mark', markedCount: 0 }); return; }

    const ops = unread.map((n) => ({
      updateOne: {
        filter: { notificationId: n._id, userId },
        update: { $setOnInsert: { notificationId: n._id, userId, readAt: new Date() } },
        upsert: true,
      },
    }));
    await NotificationRead.bulkWrite(ops as any, { ordered: false });

    res.json({ message: 'All marked as read', markedCount: unread.length });
  } catch (err: any) {
    console.error('[notifications/markAllRead]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── WATCH (follow a record) ─────────────────────────────────────────────────
// Watch's userId/workspaceId fields (and the notificationService.ts functions
// below) are still string-typed — .toString() here to match, rather than
// changing that layer.
function validModule(module: string): module is WatchModule {
  return (WATCH_MODULES as string[]).includes(module);
}

export async function watch(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = currentUser(req);
    const { module, entityId } = req.body;
    if (!module || !entityId || !validModule(module)) {
      res.status(400).json({ message: `module must be one of: ${WATCH_MODULES.join(', ')}, and entityId is required` });
      return;
    }
    if (!workspaceId) { res.status(400).json({ message: 'Workspace context required' }); return; }

    await watchRecord({ workspaceId: workspaceId.toString(), userId: userId.toString(), module, entityId });
    res.json({ message: 'Watching', watching: true });
  } catch (err: any) {
    console.error('[notifications/watch]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function unwatch(req: Request, res: Response): Promise<void> {
  try {
    const { userId } = currentUser(req);
    const module = String(req.params.module);
    const entityId = String(req.params.entityId);
    if (!validModule(module)) {
      res.status(400).json({ message: `module must be one of: ${WATCH_MODULES.join(', ')}` });
      return;
    }
    await unwatchRecord({ userId: userId.toString(), module, entityId });
    res.json({ message: 'Unwatched', watching: false });
  } catch (err: any) {
    console.error('[notifications/unwatch]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getWatchStatus(req: Request, res: Response): Promise<void> {
  try {
    const { userId } = currentUser(req);
    const module = String(req.params.module);
    const entityId = String(req.params.entityId);
    if (!validModule(module)) {
      res.status(400).json({ message: `module must be one of: ${WATCH_MODULES.join(', ')}` });
      return;
    }
    const watching = await isWatching({ userId: userId.toString(), module, entityId });
    res.json({ watching });
  } catch (err: any) {
    console.error('[notifications/watchStatus]', err);
    res.status(500).json({ message: 'Server error' });
  }
}