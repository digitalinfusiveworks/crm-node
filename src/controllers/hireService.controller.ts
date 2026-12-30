import { Request, Response } from 'express';
import HireService from '../models/HireService';
import HireServiceComment from '../models/HireServiceComment';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { createActivityNotification } from '../services/notificationService';
import { getAssigneeAccessFilter } from '../utils/recordVisibility';

const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const STATUSES = ['open', 'in_progress', 'resolved', 'closed'];
const REQUEST_TYPES = ['New Service', 'Additional Service', 'Consultation', 'Custom'];
const CONTACT_METHODS = ['Email', 'Phone', 'WhatsApp', 'Video Call'];

function isUnreadForWorkspace(t: any) {
  return t.lastActivityBy === 'support' &&
    (!t.workspaceLastSeenAt || new Date(t.updatedAt) > new Date(t.workspaceLastSeenAt));
}
function isUnreadForSupport(t: any) {
  return t.lastActivityBy === 'workspace' &&
    (!t.supportLastSeenAt || new Date(t.updatedAt) > new Date(t.supportLastSeenAt));
}

// Loads a request and checks the requester is allowed to see/act on it.
// Owners see any request in their own workspace. Team members are scoped
// by the same access tiering used by Leads/Deals/Support Tickets.
async function loadAccessibleRequest(req: Request) {
  const accountType = (req as any).accountType;
  const workspaceId = (req as any).workspaceId;

  let filter: Record<string, any> = { _id: req.params.id, isDeleted: { $ne: true } };
  if (accountType !== 'superadmin') {
    const accessFilter = await getAssigneeAccessFilter(req, workspaceId, 'createdBy', 'createdByModel');
    filter = { ...filter, ...accessFilter };
  }

  return HireService.findOne(filter);
}

// ─── Owner or permitted team member: Create Request ─────────────────────────
// POST /api/hire-services
export async function createRequest(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const userId = (req as any).userId;
    const accountType = (req as any).accountType as 'owner' | 'member';
    const {
      category, title, description, requestType, priority,
      preferredStartDate, expectedCompletionDate,
      contactName, companyName, contactEmail, contactPhone, country, state, city,
      estimatedBudget, purchaseTimeline,
      preferredContactMethod, preferredContactTime, additionalNotes,
    } = req.body;

    if (!category || !title || !description || !requestType) {
      res.status(400).json({ message: 'category, title, description and requestType are required' });
      return;
    }
    if (!contactName || !contactEmail || !contactPhone) {
      res.status(400).json({ message: 'contactName, contactEmail and contactPhone are required' });
      return;
    }
    if (!REQUEST_TYPES.includes(requestType)) {
      res.status(400).json({ message: `requestType must be one of: ${REQUEST_TYPES.join(', ')}` });
      return;
    }
    if (priority && !PRIORITIES.includes(priority)) {
      res.status(400).json({ message: `priority must be one of: ${PRIORITIES.join(', ')}` });
      return;
    }
    if (preferredContactMethod && !CONTACT_METHODS.includes(preferredContactMethod)) {
      res.status(400).json({ message: `preferredContactMethod must be one of: ${CONTACT_METHODS.join(', ')}` });
      return;
    }

    const request = await HireService.create({
      workspaceId,
      createdBy:      userId,
      createdByModel: accountType === 'member' ? 'TeamMember' : 'User',
      category, title, description, requestType,
      priority: priority || 'normal',
      preferredStartDate: preferredStartDate || null,
      expectedCompletionDate: expectedCompletionDate || null,
      contactName, companyName, contactEmail, contactPhone, country, state, city,
      estimatedBudget, purchaseTimeline,
      preferredContactMethod: preferredContactMethod || 'Email',
      preferredContactTime, additionalNotes,
      status: 'open',
      lastActivityBy: 'workspace',
      workspaceLastSeenAt: new Date(),
    });

    res.status(201).json({ message: 'Request created', request });
  } catch (err) {
    console.error('[hire-service/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── List Requests ────────────────────────────────────────────────────────────
// GET /api/hire-services
export async function getRequests(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;
    const { status, priority, workspaceId: filterWorkspaceId, createdBy: filterCreatedBy } = req.query;

    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    if (accountType === 'superadmin') {
      if (filterWorkspaceId) filter.workspaceId = filterWorkspaceId;
    } else {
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

    const requests = await HireService.find(filter).sort({ createdAt: -1 });

    if (accountType === 'owner') {
      const memberIds = [...new Set(
        requests.filter(t => t.createdByModel === 'TeamMember').map(t => String(t.createdBy))
      )];
      const members = memberIds.length
        ? await TeamMember.find({ _id: { $in: memberIds } }).select('name')
        : [];
      const memberMap = new Map(members.map(m => [String(m._id), m.name]));

      const result = requests.map(t => ({
        ...t.toObject(),
        createdByName: t.createdByModel === 'TeamMember'
          ? (memberMap.get(String(t.createdBy)) || 'Team member')
          : 'You',
        unreadForWorkspace: isUnreadForWorkspace(t),
      }));

      res.json({ requests: result });
      return;
    }

    if (accountType !== 'superadmin') {
      const result = requests.map(t => ({
        ...t.toObject(),
        unreadForWorkspace: isUnreadForWorkspace(t),
      }));
      res.json({ requests: result });
      return;
    }

    // Attach workspace name/email for the super admin's cross-workspace view
    const workspaceIds = [...new Set(requests.map(t => String(t.workspaceId)))];
    const workspaces = await User.find({ _id: { $in: workspaceIds } }).select('name email company.name');
    const workspaceMap = new Map(workspaces.map(w => [String(w._id), w]));

    const memberIds = [...new Set(
      requests.filter(t => t.createdByModel === 'TeamMember').map(t => String(t.createdBy))
    )];
    const members = memberIds.length
      ? await TeamMember.find({ _id: { $in: memberIds } }).select('name')
      : [];
    const memberMap = new Map(members.map(m => [String(m._id), m.name]));

    const result = requests.map(t => {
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

    res.json({ requests: result });
  } catch (err) {
    console.error('[hire-service/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Get Single Request (with comments) ──────────────────────────────────────
// GET /api/hire-services/:id
export async function getRequestById(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const request = await loadAccessibleRequest(req);
    if (!request) {
      res.status(404).json({ message: 'Request not found' });
      return;
    }

    if (accountType === 'owner' || accountType === 'member') {
      request.workspaceLastSeenAt = new Date();
      await request.save();
    } else if (accountType === 'superadmin') {
      request.supportLastSeenAt = new Date();
      await request.save();
    }

    const comments = await HireServiceComment.find({ requestId: request._id, isDeleted: { $ne: true } }).sort({ createdAt: 1 });

    let createdByName: string | undefined;
    if (accountType === 'owner') {
      createdByName = request.createdByModel === 'TeamMember'
        ? ((await TeamMember.findById(request.createdBy).select('name'))?.name || 'Team member')
        : 'You';
    } else if (accountType === 'superadmin') {
      createdByName = request.createdByModel === 'TeamMember'
        ? ((await TeamMember.findById(request.createdBy).select('name'))?.name || 'Team member')
        : ((await User.findById(request.createdBy).select('name'))?.name || 'Owner');
    }

    const requestPayload = createdByName
      ? { ...request.toObject(), createdByName }
      : request;

    res.json({ request: requestPayload, comments });
  } catch (err) {
    console.error('[hire-service/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Update Request ───────────────────────────────────────────────────────────
// PUT /api/hire-services/:id
// Owner or team member → may edit the request fields, only while still 'open'.
// Super admin → may update status, priority, assignedTo.
export async function updateRequest(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const userId = (req as any).userId;
    const request = await loadAccessibleRequest(req);
    if (!request) {
      res.status(404).json({ message: 'Request not found' });
      return;
    }

    if (accountType !== 'superadmin') {
      if (String(request.createdBy) !== String(userId)) {
        res.status(403).json({ message: 'Only the person who raised this request can edit it' });
        return;
      }

      if (request.status !== 'open') {
        res.status(400).json({ message: 'Request can only be edited while status is open' });
        return;
      }

      const {
        category, title, description, requestType, priority,
        preferredStartDate, expectedCompletionDate,
        contactName, companyName, contactEmail, contactPhone, country, state, city,
        estimatedBudget, purchaseTimeline,
        preferredContactMethod, preferredContactTime, additionalNotes,
      } = req.body;

      if (requestType && !REQUEST_TYPES.includes(requestType)) {
        res.status(400).json({ message: `requestType must be one of: ${REQUEST_TYPES.join(', ')}` });
        return;
      }
      if (priority && !PRIORITIES.includes(priority)) {
        res.status(400).json({ message: `priority must be one of: ${PRIORITIES.join(', ')}` });
        return;
      }
      if (preferredContactMethod && !CONTACT_METHODS.includes(preferredContactMethod)) {
        res.status(400).json({ message: `preferredContactMethod must be one of: ${CONTACT_METHODS.join(', ')}` });
        return;
      }

      if (category != null)    request.category    = category;
      if (title != null)       request.title       = title;
      if (description != null) request.description = description;
      if (requestType != null) request.requestType = requestType;
      if (priority != null)    request.priority    = priority;
      if (preferredStartDate !== undefined)     request.preferredStartDate     = preferredStartDate;
      if (expectedCompletionDate !== undefined) request.expectedCompletionDate = expectedCompletionDate;
      if (contactName != null)  request.contactName  = contactName;
      if (companyName !== undefined) request.companyName = companyName;
      if (contactEmail != null) request.contactEmail = contactEmail;
      if (contactPhone != null) request.contactPhone = contactPhone;
      if (country !== undefined) request.country = country;
      if (state !== undefined)   request.state = state;
      if (city !== undefined)    request.city = city;
      if (estimatedBudget !== undefined)  request.estimatedBudget  = estimatedBudget;
      if (purchaseTimeline !== undefined) request.purchaseTimeline = purchaseTimeline;
      if (preferredContactMethod != null)       request.preferredContactMethod = preferredContactMethod;
      if (preferredContactTime !== undefined)   request.preferredContactTime = preferredContactTime;
      if (additionalNotes !== undefined)        request.additionalNotes = additionalNotes;
    } else {
      // superadmin
      const { status, priority, assignedTo } = req.body;
      if (status != null) {
        if (!STATUSES.includes(status)) {
          res.status(400).json({ message: `status must be one of: ${STATUSES.join(', ')}` });
          return;
        }
        request.status = status;
        if (status === 'resolved') request.resolvedAt = new Date();
        if (status === 'closed')   request.closedAt = new Date();
      }
      if (priority != null) {
        if (!PRIORITIES.includes(priority)) {
          res.status(400).json({ message: `priority must be one of: ${PRIORITIES.join(', ')}` });
          return;
        }
        request.priority = priority;
      }
      if (assignedTo != null) request.assignedTo = assignedTo;

      request.lastActivityBy = 'support';
      request.supportLastSeenAt = new Date();

      if (status != null) {
        await createActivityNotification({
          workspaceId: String(request.workspaceId),
          baseRecipientIds: [String(request.createdBy)],
          module: 'hireService',
          entityId: String(request._id),
          event: 'status-changed',
          title: 'Hire Services request status updated',
          message: `"${request.title}" is now ${status}`,
          link: `/dashboard/hire-services?openId=${request._id}`,
        });
      }
    }

    await request.save();
    res.json({ message: 'Request updated', request });
  } catch (err) {
    console.error('[hire-service/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Delete Request ────────────────────────────────────────────────────────────
// DELETE /api/hire-services/:id
export async function deleteRequest(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;
    const userId = (req as any).userId;

    const filter: Record<string, any> = { _id: req.params.id, isDeleted: { $ne: true } };
    if (accountType === 'superadmin') {
      // no extra scoping — super admin can delete any
    } else if (accountType === 'owner') {
      filter.workspaceId = workspaceId;
    } else {
      filter.workspaceId = workspaceId;
      filter.createdBy = userId;
    }

    const request = await HireService.findOneAndUpdate(
      filter,
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!request) {
      res.status(404).json({ message: 'Request not found' });
      return;
    }

    res.json({ message: 'Request deleted' });
  } catch (err) {
    console.error('[hire-service/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Add Comment ─────────────────────────────────────────────────────────────
// POST /api/hire-services/:id/comments
export async function addComment(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType as 'owner' | 'member' | 'superadmin';
    const userId = (req as any).userId;
    const { message } = req.body;

    if (!message) {
      res.status(400).json({ message: 'message is required' });
      return;
    }

    const request = await loadAccessibleRequest(req);
    if (!request) {
      res.status(404).json({ message: 'Request not found' });
      return;
    }

    if (accountType !== 'superadmin' && String(request.createdBy) !== String(userId)) {
      res.status(403).json({ message: 'Only the person who raised this request can reply to it' });
      return;
    }

    const AUTHOR_MODEL: Record<string, 'User' | 'TeamMember' | 'SuperAdmin'> = {
      owner: 'User', member: 'TeamMember', superadmin: 'SuperAdmin',
    };

    const comment = await HireServiceComment.create({
      requestId:   request._id,
      authorType:  accountType,
      authorModel: (req as any).adminStaff ? 'AdminStaff' : (AUTHOR_MODEL[accountType] || 'User'),
      authorId:    userId,
      message,
    });

    request.set('updatedAt', new Date());
    request.set('lastActivityBy', accountType === 'superadmin' ? 'support' : 'workspace');
    if (accountType === 'superadmin') {
      request.supportLastSeenAt = new Date();
    } else {
      request.workspaceLastSeenAt = new Date();
    }
    await request.save();

    if (accountType === 'superadmin') {
      await createActivityNotification({
        workspaceId: String(request.workspaceId),
        baseRecipientIds: [String(request.createdBy)],
        module: 'hireService',
        entityId: String(request._id),
        event: 'comment-added',
        title: 'New reply on your Hire Services request',
        message: `Support replied on "${request.title}"`,
        link: `/dashboard/hire-services?openId=${request._id}`,
      });
    }

    res.status(201).json({ message: 'Comment added', comment, requestUpdatedAt: request.updatedAt });
  } catch (err) {
    console.error('[hire-service/comment/add]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── List Comments ────────────────────────────────────────────────────────────
// GET /api/hire-services/:id/comments
export async function getComments(req: Request, res: Response): Promise<void> {
  try {
    const request = await loadAccessibleRequest(req);
    if (!request) {
      res.status(404).json({ message: 'Request not found' });
      return;
    }

    const comments = await HireServiceComment.find({ requestId: request._id, isDeleted: { $ne: true } }).sort({ createdAt: 1 });
    res.json({ comments });
  } catch (err) {
    console.error('[hire-service/comment/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Update Comment ───────────────────────────────────────────────────────────
// PUT /api/hire-services/:id/comments/:commentId
export async function updateComment(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const userId = (req as any).userId;
    const { message } = req.body;

    if (!message) {
      res.status(400).json({ message: 'message is required' });
      return;
    }

    const request = await loadAccessibleRequest(req);
    if (!request) {
      res.status(404).json({ message: 'Request not found' });
      return;
    }

    const comment = await HireServiceComment.findOne({ _id: req.params.commentId, requestId: request._id, isDeleted: { $ne: true } });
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
    console.error('[hire-service/comment/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Delete Comment ───────────────────────────────────────────────────────────
// DELETE /api/hire-services/:id/comments/:commentId
export async function deleteComment(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const userId = (req as any).userId;

    const request = await loadAccessibleRequest(req);
    if (!request) {
      res.status(404).json({ message: 'Request not found' });
      return;
    }

    const comment = await HireServiceComment.findOne({ _id: req.params.commentId, requestId: request._id, isDeleted: { $ne: true } });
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
    console.error('[hire-service/comment/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Unread Count ──────────────────────────────────────────────────────────
// GET /api/hire-services/unread-count
export async function getUnreadCount(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;

    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    if (accountType === 'superadmin') {
      filter.lastActivityBy = 'workspace';
    } else {
      const accessFilter = await getAssigneeAccessFilter(req, workspaceId, 'createdBy', 'createdByModel');
      Object.assign(filter, accessFilter);
      filter.lastActivityBy = 'support';
    }

    const requests = await HireService.find(filter).select('updatedAt workspaceLastSeenAt supportLastSeenAt lastActivityBy');
    const count = requests.filter(t =>
      accountType === 'superadmin' ? isUnreadForSupport(t) : isUnreadForWorkspace(t)
    ).length;

    res.json({ count });
  } catch (err) {
    console.error('[hire-service/unread-count]', err);
    res.status(500).json({ message: 'Server error' });
  }
}