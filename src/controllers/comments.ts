import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Comment, { COMMENT_MODULES, type CommentModule } from '../models/Comment';
import Task from '../models/Task';
import Project from '../models/Project';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import FileAsset from '../models/FileAsset';
import { sendErrorResponse } from '../utils/errorResponse';
import { findVisibleProject, getProjectAccessFilter } from '../utils/projectVisibility';
import { getAssigneeAccessFilter } from '../utils/recordVisibility';
import { hasModulePermission } from '../middleware/auth';
import { currentActor, resolveActorName } from '../services/projectHelpers';
import { createActivityNotification } from '../services/notificationService';

/**
 * Mention markup: @[Display Name](TeamMember:66f1…)
 *
 * Parsed and VALIDATED server-side on every write — the client's mentions
 * array is ignored entirely. Without this, a crafted request notifies anyone
 * in any workspace.
 */
const MENTION_RX = /@\[([^\]]+)\]\((User|TeamMember):([0-9a-fA-F]{24})\)/g;

async function parseMentions(workspaceId: string, body: string): Promise<{ userId: any; userModel: 'User' | 'TeamMember' }[]> {
  const found = new Map<string, 'User' | 'TeamMember'>();
  for (const m of String(body).matchAll(MENTION_RX)) {
    found.set(m[3], m[2] as 'User' | 'TeamMember');
  }
  if (!found.size) return [];

  const ids = [...found.keys()];
  const [users, members] = await Promise.all([
    User.find({ _id: { $in: ids.filter((id) => found.get(id) === 'User') } }).select('_id').lean(),
    TeamMember.find({ _id: { $in: ids.filter((id) => found.get(id) === 'TeamMember') }, invitedBy: workspaceId, isDeleted: false }).select('_id').lean(),
  ]);

  const out: { userId: any; userModel: 'User' | 'TeamMember' }[] = [];
  // Only the workspace owner counts as a valid 'User' mention.
  for (const u of users) if (String(u._id) === String(workspaceId)) out.push({ userId: u._id, userModel: 'User' });
  for (const m of members) out.push({ userId: m._id, userModel: 'TeamMember' });
  return out;
}

function validModule(m: any): m is CommentModule {
  return COMMENT_MODULES.includes(m);
}

/**
 * Can the caller see the record this comment hangs off?
 * Returns the projectId to denormalise, or undefined when there isn't one.
 */
async function assertEntityAccess(
  req: Request,
  module: CommentModule,
  entityId: string,
): Promise<{ ok: boolean; projectId?: any; reason?: string }> {
  const workspaceId = (req as any).workspaceId;

  if (module === 'task') {
    const task = await Task.findOne({ _id: entityId, workspaceId, isDeleted: false }).select('projectId').lean();
    if (!task) return { ok: false, reason: 'Task not found' };
    const project = await findVisibleProject(req, workspaceId, String(task.projectId));
    if (!project) return { ok: false, reason: 'Task not found' };
    return { ok: true, projectId: task.projectId };
  }

  if (module === 'project') {
    const project = await findVisibleProject(req, workspaceId, entityId);
    if (!project) return { ok: false, reason: 'Project not found' };
    return { ok: true, projectId: project._id };
  }

  // Lead / Deal / Client / SupportTicket: the caller needs that module's read
  // permission AND must be able to see the record under the module's own
  // visibility rule — the same filter its screen uses. Scoping by workspace
  // alone let any member read, and comment on, any lead or deal.
  const spec = CRM_ACCESS[module];
  if (!spec) return { ok: false, reason: 'Unsupported module' };
  if (spec.permission && !(await hasModulePermission(req, spec.permission, 'read'))) {
    return { ok: false, reason: 'Record not found' };
  }
  let Model: mongoose.Model<any>;
  try { Model = mongoose.model(spec.model) as unknown as mongoose.Model<any>; } catch { return { ok: false, reason: 'Unsupported module' }; }
  const visible = spec.idField
    ? await getAssigneeAccessFilter(req, workspaceId, spec.idField, spec.modelField!)
    : { workspaceId };
  const doc = await Model.findOne({ ...visible, _id: entityId }).select('_id').lean();
  if (!doc) return { ok: false, reason: 'Record not found' };
  return { ok: true };
}

/** How each CRM module guards its records (mirrors its own controller). */
const CRM_ACCESS: Record<string, { model: string; permission?: string; idField?: string; modelField?: string; link: string }> = {
  lead:          { model: 'Lead',          permission: 'leads',   idField: 'assignedToId', modelField: 'assignedToModel', link: '/dashboard/leads' },
  deal:          { model: 'Deal',          permission: 'deals',   idField: 'ownerId',      modelField: 'ownerModel',      link: '/dashboard/deals' },
  client:        { model: 'Client',        permission: 'clients',                                                          link: '/dashboard/clients' },
  // Support tickets have no module permission — visibility alone, as on their screen.
  supportTicket: { model: 'SupportTicket',                        idField: 'createdBy',    modelField: 'createdByModel',  link: '/dashboard/support' },
};

// ─── CREATE ─────────────────────────────────────────────────────────────────

export async function createComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { module, entityId, body, parentCommentId, attachments } = req.body ?? {};

    if (!validModule(module)) {
      res.status(400).json({ message: `module must be one of: ${COMMENT_MODULES.join(', ')}` }); return;
    }
    if (!entityId || !mongoose.isValidObjectId(entityId)) {
      res.status(400).json({ message: 'entityId must be a valid id' }); return;
    }
    // A comment can be text, media, or both — but it can't be empty.
    const text = String(body ?? '').trim();
    const hasAttachmentIds = Array.isArray(attachments) && attachments.length > 0;
    if (!text && !hasAttachmentIds) { res.status(400).json({ message: 'Write a comment or attach a file' }); return; }

    const access = await assertEntityAccess(req, module, String(entityId));
    if (!access.ok) { res.status(404).json({ message: access.reason }); return; }

    // One level of threading, not infinite — a reply to a reply attaches to
    // the same root.
    let rootParent: any = null;
    if (parentCommentId) {
      const parent = await Comment.findOne({ _id: parentCommentId, module, entityId, isDeleted: false }).select('parentCommentId').lean();
      if (!parent) { res.status(404).json({ message: 'Parent comment not found' }); return; }
      rootParent = parent.parentCommentId ?? parent._id;
    }

    const actor = currentActor(req);
    const mentions = await parseMentions(workspaceId, text);

    // Claim any uploaded-but-unattached files. Only the uploader may claim
    // their own, and only files that aren't already attached elsewhere.
    let claimed: any[] = [];
    if (Array.isArray(attachments) && attachments.length) {
      // Only the caller's own, still-UNCLAIMED comment uploads. Without the
      // module and entityId conditions any confirmed file they had uploaded —
      // a task attachment, a project document, an expense receipt — could be
      // "claimed" and silently re-pointed at this comment.
      claimed = await FileAsset.find({
        _id: { $in: attachments },
        workspaceId,
        uploadedBy: actor.id,
        status: 'confirmed',
        module: 'commentAttachment',
        entityId: null,
      }).select('_id').lean();
    }
    // Every file id was rejected (not theirs, already used, not confirmed) and there is no text.
    if (!text && !claimed.length) { res.status(400).json({ message: 'Write a comment or attach a file' }); return; }

    const comment = await Comment.create({
      workspaceId,
      module,
      entityId,
      projectId: access.projectId ?? null,
      authorId: actor.id,
      authorModel: actor.model,
      body: text,
      mentions,
      parentCommentId: rootParent,
      attachments: claimed.map((f) => f._id),
    });

    if (claimed.length) {
      await FileAsset.updateMany(
        { _id: { $in: claimed.map((f) => f._id) } },
        { entityId: comment._id, ...(access.projectId ? { projectId: access.projectId } : {}) },
      );
    }

    // Cached counters so a task card never needs a sub-query.
    // A derived counter: it must not bump the task's updatedAt (the
    // optimistic-lock version), or the next drawer edit is a false conflict.
    if (module === 'task') {
      await Task.updateOne({ _id: entityId }, { $inc: { commentCount: 1 } }, { timestamps: false });
    }

    const actorName = await resolveActorName(actor.id, actor.model);
    const recipients = new Set<string>();

    // @mentions are ALWAYS notified, watch or no watch.
    for (const m of mentions) recipients.add(String(m.userId));

    if (module === 'task') {
      const task = await Task.findById(entityId).select('assigneeId reporterId key title projectId').lean();
      if (task?.assigneeId) recipients.add(String(task.assigneeId));
      if (task?.reporterId) recipients.add(String(task.reporterId));
      recipients.delete(String(actor.id));
      if (recipients.size) {
        await createActivityNotification({
          workspaceId,
          actorId: String(actor.id),
          baseRecipientIds: [...recipients],
          module: 'task',
          entityId: String(entityId),
          event: 'task_commented',
          title: `Comment on ${task?.key}`,
          message: `${actorName} commented on "${task?.title}"`,
          link: `/dashboard/projects?openId=${task?.projectId}&task=${entityId}`,
        });
      }
    } else if (recipients.size) {
      recipients.delete(String(actor.id));
      if (recipients.size) {
        await createActivityNotification({
          workspaceId,
          actorId: String(actor.id),
          baseRecipientIds: [...recipients],
          module: module === 'project' ? 'project' : undefined as any,
          entityId: String(entityId),
          event: 'mentioned',
          title: 'You were mentioned',
          message: `${actorName} mentioned you in a comment`,
          // To the record the comment is on — a lead, deal, client or ticket
          // used to link to the Projects page with that record's id.
          link: module === 'project'
            ? `/dashboard/projects?openId=${entityId}`
            : `${CRM_ACCESS[module]?.link ?? '/dashboard'}?openId=${entityId}`,
        });
      }
    }

    const out = comment.toObject();
    await hydrateAuthors([out]);
    await hydrateAttachments([out]);
    res.status(201).json({ comment: out });
  } catch (err: any) {
    sendErrorResponse(res, err, '[comments/create]');
  }
}

async function hydrateAuthors(comments: any[]): Promise<void> {
  const userIds = new Set<string>();
  const memberIds = new Set<string>();
  for (const c of comments) {
    (c.authorModel === 'User' ? userIds : memberIds).add(String(c.authorId));
    for (const m of c.mentions || []) (m.userModel === 'User' ? userIds : memberIds).add(String(m.userId));
  }
  const [users, members] = await Promise.all([
    User.find({ _id: { $in: [...userIds] } }).select('name email').lean(),
    TeamMember.find({ _id: { $in: [...memberIds] } }).select('name email').lean(),
  ]);
  const byId = new Map<string, any>();
  for (const u of users)   byId.set(String(u._id), { _id: u._id, name: u.name, email: u.email });
  for (const m of members) byId.set(String(m._id), { _id: m._id, name: m.name, email: m.email });

  for (const c of comments) {
    c.author = byId.get(String(c.authorId)) || null;
    c.mentionedPeople = (c.mentions || []).map((m: any) => byId.get(String(m.userId))).filter(Boolean);
  }
}

/**
 * Swap each comment's attachment ids for { _id, originalName, mimeType, sizeBytes } so the
 * thread can show a picture or play a video inline instead of a bare "Attachment 1" link.
 * Only confirmed, undeleted files come back; anything else is dropped from the comment.
 */
async function hydrateAttachments(comments: any[]): Promise<void> {
  const ids = new Set<string>();
  for (const c of comments) for (const a of c.attachments || []) ids.add(String(a?._id ?? a));
  if (!ids.size) return;
  const files = await FileAsset.find({ _id: { $in: [...ids] }, status: 'confirmed' })
    .select('originalName mimeType sizeBytes').lean();
  const byId = new Map<string, any>(files.map((f: any) => [String(f._id), f]));
  for (const c of comments) {
    c.attachments = (c.attachments || [])
      .map((a: any) => byId.get(String(a?._id ?? a)))
      .filter(Boolean)
      .map((f: any) => ({ _id: f._id, originalName: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes }));
  }
}

// ─── LIST ───────────────────────────────────────────────────────────────────

export async function listComments(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { module, entityId } = req.query;

    if (!validModule(module)) {
      res.status(400).json({ message: `module must be one of: ${COMMENT_MODULES.join(', ')}` }); return;
    }
    if (!entityId) { res.status(400).json({ message: 'entityId is required' }); return; }

    const access = await assertEntityAccess(req, module as CommentModule, String(entityId));
    if (!access.ok) { res.status(404).json({ message: access.reason }); return; }

    const filter: Record<string, any> = { workspaceId, module, entityId, isDeleted: false };
    if (req.query.authorId) filter.authorId = req.query.authorId === 'me' ? (req as any).userId : req.query.authorId;
    if (req.query.hasAttachments === 'true')  filter['attachments.0'] = { $exists: true };
    if (req.query.hasAttachments === 'false') filter['attachments.0'] = { $exists: false };
    if (req.query.from) filter.createdAt = { ...(filter.createdAt || {}), $gte: new Date(`${req.query.from}T00:00:00.000Z`) };
    if (req.query.to)   filter.createdAt = { ...(filter.createdAt || {}), $lte: new Date(`${req.query.to}T23:59:59.999Z`) };
    if (req.query.q) {
      const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.body = rx;
    }

    const sort: Record<string, 1 | -1> = String(req.query.sort || 'createdAt') === '-createdAt'
      ? { createdAt: -1 } : { createdAt: 1 };

    const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));

    // ── Thread view (no search filters): page over THREADS ─────────────────
    // A page holds whole threads — each root with ALL its replies — so a page
    // boundary never separates a reply from its root. A deleted root that
    // still has live replies stays as a tombstone, so the thread keeps its
    // shape (§8). `total` is still the number of live comments; `pages`
    // counts thread pages.
    const isSearch = ['authorId', 'hasAttachments', 'from', 'to', 'q'].some((k) => req.query[k] !== undefined && req.query[k] !== '');
    if (!isSearch) {
      const scope: Record<string, any> = { workspaceId, module, entityId: String(entityId) };
      const parentsWithLiveReplies = await Comment.distinct('parentCommentId', { ...scope, isDeleted: false, parentCommentId: { $ne: null } });
      const rootFilter: Record<string, any> = { ...scope, parentCommentId: null, $or: [{ isDeleted: false }, { _id: { $in: parentsWithLiveReplies } }] };
      const [roots, rootTotal, total] = await Promise.all([
        Comment.find(rootFilter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
        Comment.countDocuments(rootFilter),
        Comment.countDocuments({ ...scope, isDeleted: false }),
      ]);
      const replies = roots.length
        ? await Comment.find({ ...scope, isDeleted: false, parentCommentId: { $in: roots.map((r: any) => r._id) } }).sort({ createdAt: 1 }).lean()
        : [];
      const liveRoots = roots.filter((r: any) => !r.isDeleted);
      await hydrateAuthors([...liveRoots, ...replies]);
      await hydrateAttachments([...liveRoots, ...replies]);

      const byRoot = new Map<string, any[]>();
      for (const c of replies as any[]) {
        const key = String(c.parentCommentId);
        (byRoot.get(key) || byRoot.set(key, []).get(key)!).push(c);
      }
      const threaded = roots.map((r: any) => (r.isDeleted
        ? { _id: r._id, isDeleted: true, deleted: true, createdAt: r.createdAt, deletedAt: r.deletedAt, body: null, author: null, replies: byRoot.get(String(r._id)) || [] }
        : { ...r, replies: byRoot.get(String(r._id)) || [] }));
      // flat = the live comments on this page (a tombstone is structure, not a comment).
      const dir = sort.createdAt;
      const flat = [...liveRoots, ...replies].sort((a: any, b: any) => dir * (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()));

      res.json({ comments: threaded, flat, total, rootTotal, page, limit, pages: Math.ceil(rootTotal / limit) || 1 });
      return;
    }

    // ── Search: plain paging over matching comments (use `flat`) ───────────
    const [rows, total] = await Promise.all([
      Comment.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
      Comment.countDocuments(filter),
    ]);
    await hydrateAuthors(rows);
    await hydrateAttachments(rows);

    // Threading assembled server-side so the client renders a tree without
    // reconciling parent ids itself.
    const roots = rows.filter((c: any) => !c.parentCommentId);
    const repliesByRoot = new Map<string, any[]>();
    for (const c of rows as any[]) {
      if (!c.parentCommentId) continue;
      const key = String(c.parentCommentId);
      (repliesByRoot.get(key) || repliesByRoot.set(key, []).get(key)!).push(c);
    }
    const threaded = roots.map((r: any) => ({ ...r, replies: repliesByRoot.get(String(r._id)) || [] }));

    res.json({ comments: threaded, flat: rows, total, page, limit, pages: Math.ceil(total / limit) || 1 });
  } catch (err: any) {
    sendErrorResponse(res, err, '[comments/list]');
  }
}

// ─── UPDATE / DELETE ────────────────────────────────────────────────────────

export async function updateComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const actor = currentActor(req);
    const comment = await Comment.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }
    if (String(comment.authorId) !== String(actor.id)) {
      res.status(403).json({ message: 'You can only edit your own comments' }); return;
    }

    const { body } = req.body ?? {};
    const text = String(body ?? '').trim();
    // Text may only be cleared on a comment that still has media to show.
    if (!text && !(comment.attachments && comment.attachments.length)) { res.status(400).json({ message: 'body is required' }); return; }

    comment.body = text;
    comment.mentions = await parseMentions(workspaceId, comment.body) as any;
    comment.editedAt = new Date();
    await comment.save();

    const out = comment.toObject();
    await hydrateAuthors([out]);
    await hydrateAttachments([out]);
    res.json({ comment: out });
  } catch (err: any) {
    sendErrorResponse(res, err, '[comments/update]');
  }
}

export async function deleteComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const actor = currentActor(req);
    const comment = await Comment.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const isAuthor = String(comment.authorId) === String(actor.id);
    if (!isAuthor && (req as any).accountType === 'member') {
      res.status(403).json({ message: 'You can only delete your own comments' }); return;
    }

    comment.isDeleted = true;
    comment.deletedAt = new Date();
    await comment.save();

    if (comment.module === 'task') {
      await Task.updateOne({ _id: comment.entityId }, { $inc: { commentCount: -1 } }, { timestamps: false });
    }

    // A soft delete leaves a tombstone so a thread doesn't lose its shape.
    res.json({ message: 'Comment deleted', commentId: comment._id });
  } catch (err: any) {
    sendErrorResponse(res, err, '[comments/delete]');
  }
}

// ─── REACTIONS ──────────────────────────────────────────────────────────────

export async function toggleReaction(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { emoji } = req.body ?? {};
    if (!emoji || String(emoji).length > 8) { res.status(400).json({ message: 'emoji is required' }); return; }

    const comment = await Comment.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const actor = currentActor(req);
    const idx = comment.reactions.findIndex(
      (r: any) => r.emoji === emoji && String(r.userId) === String(actor.id),
    );
    if (idx >= 0) comment.reactions.splice(idx, 1);
    else comment.reactions.push({ emoji, userId: actor.id, userModel: actor.model } as any);

    await comment.save();

    const summary: Record<string, number> = {};
    for (const r of comment.reactions) summary[r.emoji] = (summary[r.emoji] || 0) + 1;

    res.json({ reactions: comment.reactions, summary, reacted: idx < 0 });
  } catch (err: any) {
    sendErrorResponse(res, err, '[comments/reactions]');
  }
}

// ─── MENTION TYPEAHEAD ──────────────────────────────────────────────────────

/**
 * Scoped to people who can actually see the record — you can't @ someone into
 * a project they have no access to.
 */
export async function mentionCandidates(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { module, entityId, q } = req.query;

    let candidateIds: string[] | null = null;

    if (module === 'task' && entityId) {
      const task = await Task.findOne({ _id: String(entityId), workspaceId, isDeleted: false }).select('projectId').lean();
      if (task) {
        const project = await Project.findById(task.projectId).select('members ownerId visibility').lean();
        if (project && project.visibility === 'members') {
          candidateIds = [String(project.ownerId), ...(project.members || []).map((m: any) => String(m.memberId))];
        }
      }
    } else if (module === 'project' && entityId) {
      const project = await Project.findOne({ _id: String(entityId), workspaceId, isDeleted: false }).select('members ownerId visibility').lean();
      if (project && project.visibility === 'members') {
        candidateIds = [String(project.ownerId), ...(project.members || []).map((m: any) => String(m.memberId))];
      }
    }

    const rx = q ? new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;

    const memberFilter: Record<string, any> = { invitedBy: workspaceId, isDeleted: false, status: { $nin: ['archived', 'suspended'] } };
    if (rx) memberFilter.$or = [{ name: rx }, { email: rx }];
    if (candidateIds) memberFilter._id = { $in: candidateIds };

    const [members, owner] = await Promise.all([
      TeamMember.find(memberFilter).select('name email').limit(20).lean(),
      User.findById(workspaceId).select('name email').lean(),
    ]);

    const results = members.map((m) => ({ _id: m._id, name: m.name, email: m.email, model: 'TeamMember' as const }));
    if (owner && (!rx || rx.test(owner.name) || rx.test(owner.email))) {
      if (!candidateIds || candidateIds.includes(String(owner._id))) {
        results.unshift({ _id: owner._id, name: owner.name, email: owner.email, model: 'User' as any });
      }
    }

    res.json({
      candidates: results,
      // The markup the client should insert, so mention formatting lives in
      // one place rather than being re-invented per screen.
      markupTemplate: '@[{name}]({model}:{id})',
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[comments/mentionCandidates]');
  }
}

/** Comments that mention the caller — the "mentions" inbox. */
export async function myMentions(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const userId = (req as any).userId;

    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '25'), 10) || 25));
    const rows = await Comment.find({
      workspaceId, isDeleted: false, 'mentions.userId': userId,
    }).sort({ createdAt: -1 }).limit(limit).lean();

    await hydrateAuthors(rows);
    await hydrateAttachments(rows);
    res.json({ mentions: rows, total: rows.length });
  } catch (err: any) {
    sendErrorResponse(res, err, '[comments/myMentions]');
  }
}