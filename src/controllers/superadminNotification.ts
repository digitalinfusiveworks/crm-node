import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Notification from '../models/Notification';
import User from '../models/User';
import { createPushNotification, PushRecipientType } from '../services/notificationService';

const RECIPIENT_TYPES: PushRecipientType[] = ['workspace-all', 'selected-workspaces', 'broadcast-all'];

// ─── SEND (single workspace, selected workspaces, or everyone) ────────────────
export async function sendNotification(req: Request, res: Response): Promise<void> {
  try {
    const senderId = String((req as any).userId);
    const { recipientType, workspaceId, targetWorkspaceIds, title, message, link, emailCategory } = req.body;

    if (!title || !message) {
      res.status(400).json({ message: 'title and message are required' });
      return;
    }
    if (!recipientType || !RECIPIENT_TYPES.includes(recipientType)) {
      res.status(400).json({ message: `recipientType must be one of: ${RECIPIENT_TYPES.join(', ')}` });
      return;
    }

    if (emailCategory !== undefined && emailCategory !== null && emailCategory !== ''
        && !['serviceStatus', 'productUpdates'].includes(emailCategory)) {
      res.status(400).json({ message: 'emailCategory must be "serviceStatus" or "productUpdates" (or omitted for in-app only)' });
      return;
    }

    if (recipientType === 'workspace-all') {
      if (!workspaceId || !mongoose.Types.ObjectId.isValid(workspaceId)) {
        res.status(400).json({ message: 'workspaceId is required and must be valid for recipientType "workspace-all"' });
        return;
      }
      const exists = await User.exists({ _id: workspaceId });
      if (!exists) { res.status(404).json({ message: 'Workspace not found' }); return; }
    }

    if (recipientType === 'selected-workspaces') {
      if (!Array.isArray(targetWorkspaceIds) || targetWorkspaceIds.length === 0) {
        res.status(400).json({ message: 'targetWorkspaceIds (non-empty array) is required for recipientType "selected-workspaces"' });
        return;
      }
      const invalid = targetWorkspaceIds.filter((id: string) => !mongoose.Types.ObjectId.isValid(id));
      if (invalid.length) { res.status(400).json({ message: `Invalid workspace id(s): ${invalid.join(', ')}` }); return; }
    }

    const notification = await createPushNotification({
      senderId,
      recipientType,
      workspaceId: recipientType === 'workspace-all' ? String(workspaceId) : undefined,
      targetWorkspaceIds: recipientType === 'selected-workspaces' ? targetWorkspaceIds.map(String) : undefined,
      title,
      message,
      link,
      emailCategory: emailCategory || undefined,
    });

    res.status(201).json({ message: 'Notification sent', notification });
  } catch (err: any) {
    console.error('[superadmin/notifications/send]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── SENT HISTORY ────────────────────────────────────────────────────────────
export async function listSentNotifications(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, parseInt(String(req.query.page ?? '1')));
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '30'))));

    const filter = { source: 'push' as const };
    const total = await Notification.countDocuments(filter);
    const notifications = await Notification.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    res.json({ total, page, limit, notifications });
  } catch (err: any) {
    console.error('[superadmin/notifications/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}


// GET /api/superadmin/notifications/recipients?search=&limit=
// Just enough to pick a workspace to notify (id, owner name/email, company name) — deliberately
// narrower than /api/superadmin/workspaces, so staff who may send announcements don't get the
// full customer records.
export async function listRecipientOptions(req: Request, res: Response): Promise<void> {
  try {
    const search = (req.query.search as string | undefined)?.trim();
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));
    const filter: any = {};
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: rx }, { email: rx }, { 'company.name': rx }];
    }
    const owners = await User.find(filter).select('name email company.name').sort({ createdAt: -1 }).limit(limit).lean();
    res.json({
      workspaces: owners.map((o: any) => ({ id: o._id, ownerName: o.name, ownerEmail: o.email, company: { name: o.company?.name || '' } })),
    });
  } catch (err) {
    console.error('[superadmin/notifications/recipients]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
