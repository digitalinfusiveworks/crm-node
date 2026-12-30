import { Request, Response } from 'express';
import SupportTicket from '../models/SupportTicket';
import SupportTicketComment from '../models/SupportTicketComment';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { createActivityNotification } from '../services/notificationService';
import { getAssigneeAccessFilter } from '../utils/recordVisibility';

const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const STATUSES = ['open', 'in_progress', 'resolved', 'closed'];

function isUnreadForWorkspace(t: any) {
  return t.lastActivityBy === 'support' &&
    (!t.workspaceLastSeenAt || new Date(t.updatedAt) > new Date(t.workspaceLastSeenAt));
}
function isUnreadForSupport(t: any) {
  return t.lastActivityBy === 'workspace' &&
    (!t.supportLastSeenAt || new Date(t.updatedAt) > new Date(t.supportLastSeenAt));
}

// Loads a ticket and checks the requester is allowed to see/act on it.
// Owners see any ticket in their own workspace. Team members are scoped
async function loadAccessibleTicket(req: Request) {
  const accountType = (req as any).accountType;
  const workspaceId = (req as any).workspaceId;

  let filter: Record<string, any> = { _id: req.params.id, isDeleted: { $ne: true } };
  if (accountType !== 'superadmin') {
    // Owner/Admin-accessLevel → every workspace ticket. Manager → their own +
    // their reporting chain's. Executive → only tickets they personally filed.
    const accessFilter = await getAssigneeAccessFilter(req, workspaceId, 'createdBy', 'createdByModel');
    filter = { ...filter, ...accessFilter };
  }

  return SupportTicket.findOne(filter);
}

// ─── Owner or permitted team member: Create Ticket ──────────────────────────
// POST /api/support-tickets

export async function createTicket(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const userId = (req as any).userId;
    const accountType = (req as any).accountType as 'owner' | 'member';
    const { subject, description, category, priority } = req.body;

    if (!subject || !description || !category) {
      res.status(400).json({ message: 'subject, description and category are required' });
      return;
    }

    if (priority && !PRIORITIES.includes(priority)) {
      res.status(400).json({ message: `priority must be one of: ${PRIORITIES.join(', ')}` });
      return;
    }

    const ticket = await SupportTicket.create({
      workspaceId,
      createdBy:      userId,
      createdByModel: accountType === 'member' ? 'TeamMember' : 'User',
      subject,
      description,
      category,
      priority: priority || 'medium',
      status: 'open',
      lastActivityBy: 'workspace',
      workspaceLastSeenAt: new Date(), 
    });

    res.status(201).json({ message: 'Ticket created', ticket });
  } catch (err) {
    console.error('[support-ticket/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── List Tickets ────────────────────────────────────────────────────────────
// GET /api/support-tickets
// Owner → tickets for their own workspace. Super admin → tickets across all
// workspaces (with workspace name/email attached for context).
export async function getTickets(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;
    const { status, priority, workspaceId: filterWorkspaceId, createdBy: filterCreatedBy } = req.query;

    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    if (accountType === 'superadmin') {
      if (filterWorkspaceId) filter.workspaceId = filterWorkspaceId;
    } else {
      // Owner/Admin-accessLevel → every workspace ticket. Manager → their own +
      // their reporting chain's. Executive → only tickets they personally filed.
      const accessFilter = await getAssigneeAccessFilter(req, workspaceId, 'createdBy', 'createdByModel');
      Object.assign(filter, accessFilter);
      if (accountType === 'owner' && filterCreatedBy) filter.createdBy = filterCreatedBy;
    }

    if (status) {
      if (!STATUSES.includes(String(status))) {
        res.status(400).json({ message: `status must be one of: ${STATUSES.join(', ')}` });
        return;
      }
      filter.status = status;
    }
    if (priority) {
      if (!PRIORITIES.includes(String(priority))) {
        res.status(400).json({ message: `priority must be one of: ${PRIORITIES.join(', ')}` });
        return;
      }
      filter.priority = priority;
    }

    const tickets = await SupportTicket.find(filter).sort({ createdAt: -1 });

    if (accountType === 'owner') {
      const memberIds = [...new Set(
        tickets.filter(t => t.createdByModel === 'TeamMember').map(t => String(t.createdBy))
      )];
      const members = memberIds.length
        ? await TeamMember.find({ _id: { $in: memberIds } }).select('name')
        : [];
      const memberMap = new Map(members.map(m => [String(m._id), m.name]));

      const result = tickets.map(t => ({
        ...t.toObject(),
        createdByName: t.createdByModel === 'TeamMember'
          ? (memberMap.get(String(t.createdBy)) || 'Team member')
          : 'You',
        unreadForWorkspace: isUnreadForWorkspace(t),
      }));

      res.json({ tickets: result });
      return;
    }

    if (accountType !== 'superadmin') {
      const result = tickets.map(t => ({
        ...t.toObject(),
        unreadForWorkspace: isUnreadForWorkspace(t),
      }));
      res.json({ tickets: result });
      return;
    }

    // Attach workspace name/email for the super admin's cross-workspace view
    const workspaceIds = [...new Set(tickets.map(t => String(t.workspaceId)))];
    const workspaces = await User.find({ _id: { $in: workspaceIds } }).select('name email company.name');
    const workspaceMap = new Map(workspaces.map(w => [String(w._id), w]));

    
    const memberIds = [...new Set(
      tickets.filter(t => t.createdByModel === 'TeamMember').map(t => String(t.createdBy))
    )];
    const members = memberIds.length
      ? await TeamMember.find({ _id: { $in: memberIds } }).select('name')
      : [];
    const memberMap = new Map(members.map(m => [String(m._id), m.name]));

    const result = tickets.map(t => {
      const w = workspaceMap.get(String(t.workspaceId));
      return {
        ...t.toObject(),
        workspace: w ? { _id: w._id, name: w.name, email: w.email, companyName: w.company?.name } : null,
        createdByName: t.createdByModel === 'TeamMember'
          ? (memberMap.get(String(t.createdBy)) || 'Team member')
          : (w?.name || 'Owner'),
        unreadForSupport: isUnreadForSupport(t),
      };
    });

    res.json({ tickets: result });
  } catch (err) {
    console.error('[support-ticket/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Get Single Ticket (with comments) ──────────────────────────────────────
// GET /api/support-tickets/:id

export async function getTicketById(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const ticket = await loadAccessibleTicket(req);
    if (!ticket) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }

    
    if (accountType === 'owner' || accountType === 'member') {
      ticket.workspaceLastSeenAt = new Date();
      await ticket.save();
    } else if (accountType === 'superadmin') {
      ticket.supportLastSeenAt = new Date();
      await ticket.save();
    }

    const comments = await SupportTicketComment.find({ ticketId: ticket._id, isDeleted: { $ne: true } }).sort({ createdAt: 1 });

    let createdByName: string | undefined;
    if (accountType === 'owner') {
      createdByName = ticket.createdByModel === 'TeamMember'
        ? ((await TeamMember.findById(ticket.createdBy).select('name'))?.name || 'Team member')
        : 'You';
    } else if (accountType === 'superadmin') {
      createdByName = ticket.createdByModel === 'TeamMember'
        ? ((await TeamMember.findById(ticket.createdBy).select('name'))?.name || 'Team member')
        : ((await User.findById(ticket.createdBy).select('name'))?.name || 'Owner');
    }

    const ticketPayload = createdByName
      ? { ...ticket.toObject(), createdByName }
      : ticket;

    res.json({ ticket: ticketPayload, comments });
  } catch (err) {
    console.error('[support-ticket/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Update Ticket ───────────────────────────────────────────────────────────
// PUT /api/support-tickets/:id
// Owner or team member → may edit subject/description/category/priority, only while still 'open'.
// Super admin → may update status, priority, category, assignedTo.
export async function updateTicket(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const userId = (req as any).userId;
    const ticket = await loadAccessibleTicket(req);
    if (!ticket) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }

    if (accountType !== 'superadmin') {
      if (String(ticket.createdBy) !== String(userId)) {
        res.status(403).json({ message: 'Only the person who raised this ticket can edit it' });
        return;
      }

      if (ticket.status !== 'open') {
        res.status(400).json({ message: 'Ticket can only be edited while status is open' });
        return;
      }
      const { subject, description, category, priority } = req.body;
      if (priority && !PRIORITIES.includes(priority)) {
        res.status(400).json({ message: `priority must be one of: ${PRIORITIES.join(', ')}` });
        return;
      }
      if (subject != null)     ticket.subject     = subject;
      if (description != null) ticket.description = description;
      if (category != null)    ticket.category    = category;
      if (priority != null)    ticket.priority    = priority;
    } else {
      // superadmin
      const { status, priority, category, assignedTo } = req.body;
      if (status != null) {
        if (!STATUSES.includes(status)) {
          res.status(400).json({ message: `status must be one of: ${STATUSES.join(', ')}` });
          return;
        }
        ticket.status = status;
        if (status === 'resolved') ticket.resolvedAt = new Date();
        if (status === 'closed')   ticket.closedAt = new Date();
      }
      if (priority != null) {
        if (!PRIORITIES.includes(priority)) {
          res.status(400).json({ message: `priority must be one of: ${PRIORITIES.join(', ')}` });
          return;
        }
        ticket.priority = priority;
      }
      if (category != null)   ticket.category   = category;
      if (assignedTo != null) ticket.assignedTo = assignedTo;

      ticket.lastActivityBy = 'support';
      ticket.supportLastSeenAt = new Date();

      if (status != null) {
        await createActivityNotification({
          workspaceId: String(ticket.workspaceId),
          baseRecipientIds: [String(ticket.createdBy)],
          module: 'supportTicket',
          entityId: String(ticket._id),
          event: 'status-changed',
          title: 'Support ticket status updated',
          message: `"${ticket.subject}" is now ${status}`,
          link: `/dashboard/support?openId=${ticket._id}`,
        });
      }
    }

    await ticket.save();
    res.json({ message: 'Ticket updated', ticket });
  } catch (err) {
    console.error('[support-ticket/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Delete Ticket ────────────────────────────────────────────────────────────
// DELETE /api/support-tickets/:id
export async function deleteTicket(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;
    const userId = (req as any).userId;

    const filter: Record<string, any> = { _id: req.params.id, isDeleted: { $ne: true } };
    if (accountType === 'superadmin') {

    } else if (accountType === 'owner') {
      filter.workspaceId = workspaceId;
    } else {
      filter.workspaceId = workspaceId;
      filter.createdBy = userId;
    }

    const ticket = await SupportTicket.findOneAndUpdate(
      filter,
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!ticket) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }

    res.json({ message: 'Ticket deleted' });
  } catch (err) {
    console.error('[support-ticket/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Add Comment ─────────────────────────────────────────────────────────────
// POST /api/support-tickets/:id/comments
export async function addComment(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType as 'owner' | 'member' | 'superadmin';
    const userId = (req as any).userId;
    const { message } = req.body;

    if (!message) {
      res.status(400).json({ message: 'message is required' });
      return;
    }

    const ticket = await loadAccessibleTicket(req);
    if (!ticket) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }

    if (accountType !== 'superadmin' && String(ticket.createdBy) !== String(userId)) {
      res.status(403).json({ message: 'Only the person who raised this ticket can reply to it' });
      return;
    }

    const AUTHOR_MODEL: Record<string, 'User' | 'TeamMember' | 'SuperAdmin'> = {
      owner: 'User', member: 'TeamMember', superadmin: 'SuperAdmin',
    };

    const comment = await SupportTicketComment.create({
      ticketId:    ticket._id,
      authorType:  accountType,
      authorModel: (req as any).adminStaff ? 'AdminStaff' : (AUTHOR_MODEL[accountType] || 'User'),
      authorId:    userId,
      message,
    });

    ticket.set('updatedAt', new Date());
    ticket.set('lastActivityBy', accountType === 'superadmin' ? 'support' : 'workspace');
    if (accountType === 'superadmin') {
      ticket.supportLastSeenAt = new Date();
    } else {
      ticket.workspaceLastSeenAt = new Date();
    }
    await ticket.save();

    // Only the superadmin → workspace direction notifies in-app in this phase;
    // SuperAdmin keeps using their own ticket dashboard to see workspace replies.
    if (accountType === 'superadmin') {
      await createActivityNotification({
        workspaceId: String(ticket.workspaceId),
        baseRecipientIds: [String(ticket.createdBy)],
        module: 'supportTicket',
        entityId: String(ticket._id),
        event: 'comment-added',
        title: 'New reply on your support ticket',
        message: `Support replied on "${ticket.subject}"`,
        link: `/dashboard/support?openId=${ticket._id}`,
      });
    }

    res.status(201).json({ message: 'Comment added', comment, ticketUpdatedAt: ticket.updatedAt });
  } catch (err) {
    console.error('[support-ticket/comment/add]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── List Comments ────────────────────────────────────────────────────────────
// GET /api/support-tickets/:id/comments
export async function getComments(req: Request, res: Response): Promise<void> {
  try {
    const ticket = await loadAccessibleTicket(req);
    if (!ticket) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }

    const comments = await SupportTicketComment.find({ ticketId: ticket._id, isDeleted: { $ne: true } }).sort({ createdAt: 1 });
    res.json({ comments });
  } catch (err) {
    console.error('[support-ticket/comment/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Update Comment ───────────────────────────────────────────────────────────
// PUT /api/support-tickets/:id/comments/:commentId
export async function updateComment(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const userId = (req as any).userId;
    const { message } = req.body;

    if (!message) {
      res.status(400).json({ message: 'message is required' });
      return;
    }

    const ticket = await loadAccessibleTicket(req);
    if (!ticket) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }

    const comment = await SupportTicketComment.findOne({ _id: req.params.commentId, ticketId: ticket._id, isDeleted: { $ne: true } });
    if (!comment) {
      res.status(404).json({ message: 'Comment not found' });
      return;
    }

    if (comment.authorType !== accountType || String(comment.authorId) !== String(userId)) {
      res.status(403).json({ message: 'You can only edit your own comment' });
      return;
    }

    comment.message = message;
    comment.editedAt = new Date();
    await comment.save();

    res.json({ message: 'Comment updated', comment });
  } catch (err) {
    console.error('[support-ticket/comment/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Delete Comment ───────────────────────────────────────────────────────────
// DELETE /api/support-tickets/:id/comments/:commentId
export async function deleteComment(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const userId = (req as any).userId;

    const ticket = await loadAccessibleTicket(req);
    if (!ticket) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }

    const comment = await SupportTicketComment.findOne({ _id: req.params.commentId, ticketId: ticket._id, isDeleted: { $ne: true } });
    if (!comment) {
      res.status(404).json({ message: 'Comment not found' });
      return;
    }

    if (comment.authorType !== accountType || String(comment.authorId) !== String(userId)) {
      res.status(403).json({ message: 'You can only delete your own comment' });
      return;
    }

    comment.isDeleted = true;
    comment.deletedAt = new Date();
    await comment.save();
    res.json({ message: 'Comment deleted' });
  } catch (err) {
    console.error('[support-ticket/comment/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Unread Count ──────────────────────────────────────────────────────────
// GET /api/support-tickets/unread-count
export async function getUnreadCount(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;

    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    if (accountType === 'superadmin') {
      filter.lastActivityBy = 'workspace';
    } else {
      // Owner/Admin-accessLevel → every workspace ticket. Manager → their own +
      // their reporting chain's. Executive → only tickets they personally filed.
      const accessFilter = await getAssigneeAccessFilter(req, workspaceId, 'createdBy', 'createdByModel');
      Object.assign(filter, accessFilter);
      filter.lastActivityBy = 'support';
    }

    const tickets = await SupportTicket.find(filter).select('updatedAt workspaceLastSeenAt supportLastSeenAt lastActivityBy');
    const count = tickets.filter(t =>
      accountType === 'superadmin' ? isUnreadForSupport(t) : isUnreadForWorkspace(t)
    ).length;

    res.json({ count });
  } catch (err) {
    console.error('[support-ticket/unread-count]', err);
    res.status(500).json({ message: 'Server error' });
  }
}