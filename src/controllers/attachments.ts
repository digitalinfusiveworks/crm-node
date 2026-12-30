import { Request, Response } from 'express';
import mongoose from 'mongoose';
import FileAsset from '../models/FileAsset';
import Task from '../models/Task';
import Project from '../models/Project';
import Comment from '../models/Comment';
import { sendErrorResponse } from '../utils/errorResponse';
import { findVisibleProject, canWriteProject } from '../utils/projectVisibility';
import { validateFileUpload, type FileModule } from '../config/fileUploads';
import {
  getPresignedUploadUrl, getPresignedDownloadUrl, headObject, deleteObject, buildObjectKey,
} from '../services/s3Service';
import { assertStorageQuota, QuotaExceededError, getPlanForWorkspace } from '../utils/quotas';
import { currentActor, resolveActorName, fmtDateTime, pushActivity } from '../services/projectHelpers';
import { createActivityNotification } from '../services/notificationService';

function fail(res: Response, err: any, tag: string): void {
  if (err instanceof QuotaExceededError) {
    res.status(413).json({ message: err.message, code: err.code, ...err.details });
    return;
  }
  sendErrorResponse(res, err, tag);
}

/**
 * Types that render inline are served inline; everything else downloads.
 *
 * `.svg` is deliberately NOT in the allow-list at the config layer: it's an
 * image by every UI convention and it can carry <script>, which makes an
 * attachment opened from your own domain stored XSS. This list is the second
 * line of defence — anything not on it gets Content-Disposition: attachment,
 * so even a mislabelled file downloads instead of executing.
 */
const INLINE_SAFE = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'video/mp4', 'video/webm', 'video/quicktime'];

function mimeGroup(mime: string): string {
  if (!mime) return 'other';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.includes('spreadsheet') || mime.includes('excel') || mime === 'text/csv') return 'spreadsheet';
  if (mime.includes('word') || mime.includes('document') || mime.startsWith('text/')) return 'document';
  if (mime.includes('zip') || mime.includes('compressed') || mime.includes('rar') || mime.includes('7z')) return 'archive';
  return 'other';
}

/** Current confirmed storage use for a workspace. */
async function usedBytes(workspaceId: string): Promise<number> {
  const agg = await FileAsset.aggregate([
    { $match: { workspaceId: new mongoose.Types.ObjectId(String(workspaceId)), status: 'confirmed' } },
    { $group: { _id: null, bytes: { $sum: '$sizeBytes' } } },
  ]);
  return agg[0]?.bytes ?? 0;
}

interface UploadTarget {
  module: FileModule;
  entityId: any | null;
  projectId: any | null;
}

const belongsToProject = (asset: any, projectId: unknown): boolean => !!asset.projectId && String(asset.projectId) === String(projectId);

async function issueUploadUrl(req: Request, res: Response, target: UploadTarget): Promise<void> {
  const workspaceId = (req as any).workspaceId;
  const { fileName, mimeType, sizeBytes } = req.body ?? {};

  if (!fileName || !mimeType || !Number.isFinite(Number(sizeBytes))) {
    res.status(400).json({ message: 'fileName, mimeType and sizeBytes are required' });
    return;
  }

  const validationError = validateFileUpload(target.module, String(mimeType), Number(sizeBytes));
  if (validationError) { res.status(400).json({ message: validationError }); return; }

  // Checked HERE, at upload-URL time — not at confirm. Telling someone they're
  // out of space after they've waited for a 40MB upload is a bad way to
  // deliver that news.
  await assertStorageQuota(workspaceId, await usedBytes(workspaceId), Number(sizeBytes));

  const actor = currentActor(req);
  const key = buildObjectKey({
    workspaceId: String(workspaceId),
    module: target.module,
    entityId: target.entityId ? String(target.entityId) : undefined,
    fileName: String(fileName),
  });

  const asset = await FileAsset.create({
    workspaceId,
    module: target.module,
    entityId: target.entityId,
    projectId: target.projectId,
    bucket: process.env.AWS_S3_BUCKET,
    key,
    originalName: String(fileName),
    mimeType: String(mimeType),
    sizeBytes: Number(sizeBytes),
    uploadedBy: actor.id,
    uploadedByModel: actor.model,
    status: 'pending',
  });

  const uploadUrl = await getPresignedUploadUrl({ key, contentType: String(mimeType) });

  res.status(201).json({
    fileId: asset._id,
    uploadUrl,
    key,
    expiresInSeconds: 600,
    next: `Upload the bytes with a PUT to uploadUrl, then POST the confirm endpoint with fileId.`,
  });
}

async function confirmUpload(req: Request, res: Response, fileId: string, expectEntity: any): Promise<void> {
  const workspaceId = (req as any).workspaceId;
  const asset = await FileAsset.findOne({ _id: fileId, workspaceId, status: 'pending' });
  if (!asset) { res.status(404).json({ message: 'No pending upload with that id' }); return; }
  if (expectEntity && String(asset.entityId) !== String(expectEntity)) {
    res.status(404).json({ message: 'That upload does not belong to this record' }); return;
  }

  // Verify the object actually landed, and record the REAL size and type —
  // never what the client claimed.
  const head = await headObject(asset.key);
  if (!head) {
    res.status(422).json({ message: 'The file has not arrived in storage yet. Finish the upload, then confirm.' });
    return;
  }

  asset.sizeBytes = head.sizeBytes;
  asset.mimeType = head.contentType || asset.mimeType;
  asset.status = 'confirmed';
  await asset.save();

  return;
}

// ─── TASK ATTACHMENTS ───────────────────────────────────────────────────────

export async function taskUploadUrl(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const task = await Task.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).select('projectId').lean();
    if (!task) { res.status(404).json({ message: 'Task not found' }); return; }

    const project = await findVisibleProject(req, workspaceId, String(task.projectId));
    if (!project) { res.status(404).json({ message: 'Task not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    await issueUploadUrl(req, res, { module: 'taskAttachment', entityId: task._id, projectId: task.projectId });
  } catch (err: any) {
    fail(res, err, '[attachments/taskUploadUrl]');
  }
}

export async function taskConfirmUpload(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const task = await Task.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!task) { res.status(404).json({ message: 'Task not found' }); return; }

    await confirmUpload(req, res, String(req.params.fileId), task._id);
    if (res.headersSent) return;

    task.attachmentCount = await FileAsset.countDocuments({ entityId: task._id, module: 'taskAttachment', status: 'confirmed' });
    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    pushActivity(task, { text: `File attached on ${fmtDateTime(new Date())}`, actor: actorName, type: 'attachment_added' });
    await task.save();

    await createActivityNotification({
      workspaceId,
      actorId: String(actor.id),
      baseRecipientIds: [task.assigneeId, task.reporterId].filter(Boolean).map(String),
      module: 'task',
      entityId: String(task._id),
      event: 'task_attachment_added',
      title: `File added to ${task.key}`,
      message: `${actorName} attached a file to "${task.title}"`,
      link: `/dashboard/projects?openId=${task.projectId}&task=${task._id}`,
    });

    const asset = await FileAsset.findById(req.params.fileId).lean();
    // The save above added an activity entry, so the task has a new version.
    res.json({ file: asset, attachmentCount: task.attachmentCount, updatedAt: task.updatedAt });
  } catch (err: any) {
    fail(res, err, '[attachments/taskConfirm]');
  }
}

export async function listTaskAttachments(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const task = await Task.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).select('projectId').lean();
    if (!task) { res.status(404).json({ message: 'Task not found' }); return; }
    const project = await findVisibleProject(req, workspaceId, String(task.projectId));
    if (!project) { res.status(404).json({ message: 'Task not found' }); return; }

    const filter: Record<string, any> = { workspaceId, entityId: task._id, module: 'taskAttachment', status: 'confirmed' };
    if (req.query.uploadedBy) filter.uploadedBy = req.query.uploadedBy === 'me' ? (req as any).userId : req.query.uploadedBy;

    let files = await FileAsset.find(filter).sort({ createdAt: -1 }).lean();
    if (req.query.mimeGroup) {
      const groups = String(req.query.mimeGroup).split(',').map((s) => s.trim());
      files = files.filter((f) => groups.includes(mimeGroup(f.mimeType)));
    }
    if (req.query.q) {
      const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      files = files.filter((f) => rx.test(f.originalName));
    }

    res.json({
      files: files.map((f) => ({ ...f, mimeGroup: mimeGroup(f.mimeType) })),
      total: files.length,
      totalSizeBytes: files.reduce((s, f) => s + (f.sizeBytes ?? 0), 0),
    });
  } catch (err: any) {
    fail(res, err, '[attachments/listTask]');
  }
}

// ─── PROJECT DOCUMENTS ──────────────────────────────────────────────────────

export async function projectUploadUrl(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }
    await issueUploadUrl(req, res, { module: 'projectDocument', entityId: project._id, projectId: project._id });
  } catch (err: any) {
    fail(res, err, '[attachments/projectUploadUrl]');
  }
}

export async function projectConfirmUpload(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    await confirmUpload(req, res, String(req.params.fileId), project._id);
    if (res.headersSent) return;

    const actor = currentActor(req);
    pushActivity(project, {
      text: `Document uploaded on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'document_added',
    });
    await project.save();

    const asset = await FileAsset.findById(req.params.fileId).lean();
    res.json({ file: asset });
  } catch (err: any) {
    fail(res, err, '[attachments/projectConfirm]');
  }
}

export async function updateProjectDocument(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const asset = await FileAsset.findOne({ _id: req.params.fileId, workspaceId, status: 'confirmed' });
    if (!asset || !belongsToProject(asset, project._id)) { res.status(404).json({ message: 'File not found' }); return; }

    // The S3 key never changes — renaming a stored object is a copy-and-delete
    // and there's no reason to pay for that just to change a label.
    if (req.body?.originalName) (asset as any).originalName = String(req.body.originalName).trim();
    if (req.body?.description !== undefined) (asset as any).description = req.body.description;
    if (req.body?.label !== undefined)       (asset as any).label = req.body.label;
    await asset.save();

    res.json({ file: asset });
  } catch (err: any) {
    fail(res, err, '[attachments/updateDocument]');
  }
}

/**
 * The Files tab: project documents PLUS every task attachment PLUS every
 * comment attachment in the project. One query, thanks to the denormalised
 * projectId on FileAsset.
 */
export async function listProjectFiles(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const filter: Record<string, any> = { workspaceId, projectId: project._id, status: 'confirmed' };

    const sources = req.query.source ? String(req.query.source).split(',').map((s) => s.trim()) : null;
    if (sources) {
      const moduleMap: Record<string, string> = { project: 'projectDocument', task: 'taskAttachment', comment: 'commentAttachment' };
      const modules = sources.map((s) => moduleMap[s]).filter(Boolean);
      if (!modules.length) { res.status(400).json({ message: 'source must be a CSV of project, task, comment' }); return; }
      filter.module = { $in: modules };
    }
    if (req.query.taskId)     filter.entityId = req.query.taskId;
    if (req.query.uploadedBy) filter.uploadedBy = req.query.uploadedBy === 'me' ? (req as any).userId : req.query.uploadedBy;
    if (req.query.from) filter.createdAt = { ...(filter.createdAt || {}), $gte: new Date(`${req.query.from}T00:00:00.000Z`) };
    if (req.query.to)   filter.createdAt = { ...(filter.createdAt || {}), $lte: new Date(`${req.query.to}T23:59:59.999Z`) };

    const sortParam = String(req.query.sort || '-createdAt');
    const sort: Record<string, 1 | -1> = sortParam.startsWith('-')
      ? { [sortParam.slice(1)]: -1 } : { [sortParam]: 1 };

    let files = await FileAsset.find(filter).sort(sort).limit(1000).lean();

    if (req.query.mimeGroup) {
      const groups = String(req.query.mimeGroup).split(',').map((s) => s.trim());
      files = files.filter((f) => groups.includes(mimeGroup(f.mimeType)));
    }
    if (req.query.q) {
      const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      files = files.filter((f) => rx.test(f.originalName) || rx.test((f as any).description || ''));
    }

    // Resolve the task each attachment hangs off, so the Files tab can show
    // "WEB-142" beside the row.
    const taskIds = files.filter((f) => f.module === 'taskAttachment').map((f) => f.entityId).filter(Boolean) as any[];
    const tasks = await Task.find({ _id: { $in: taskIds } }).select('key title').lean();
    const taskById = new Map(tasks.map((t) => [String(t._id), t]));

    res.json({
      files: files.map((f) => ({
        ...f,
        mimeGroup: mimeGroup(f.mimeType),
        source: f.module === 'projectDocument' ? 'project' : f.module === 'taskAttachment' ? 'task' : 'comment',
        task: f.module === 'taskAttachment' ? taskById.get(String(f.entityId)) || null : null,
      })),
      total: files.length,
      totalSizeBytes: files.reduce((s, f) => s + (f.sizeBytes ?? 0), 0),
    });
  } catch (err: any) {
    fail(res, err, '[attachments/listProjectFiles]');
  }
}

// ─── DOWNLOAD / DELETE ──────────────────────────────────────────────────────

/**
 * A fresh presigned GET, never a stored URL — a stored S3 URL either expires
 * and breaks, or doesn't expire and leaks.
 */
export async function getDownloadUrl(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const asset = await FileAsset.findOne({ _id: req.params.fileId, workspaceId, status: 'confirmed' }).lean();
    // Only files of the project in the address: this route must not hand out any other file of the workspace.
    if (!asset || !belongsToProject(asset, req.params.id)) { res.status(404).json({ message: 'File not found' }); return; }
    const project = await findVisibleProject(req, workspaceId, String(req.params.id));
    if (!project) { res.status(404).json({ message: 'File not found' }); return; }

    const inline = INLINE_SAFE.includes(asset.mimeType);
    const url = await getPresignedDownloadUrl({
      key: asset.key,
      // Anything that isn't a plain image or PDF is forced to download rather
      // than render, so a mislabelled HTML or SVG file can't execute against
      // your own origin. `downloadFileName` is what sets Content-Disposition
      // in the existing s3Service.
      ...(inline ? {} : { downloadFileName: asset.originalName }),
    });

    res.json({ url, expiresInSeconds: 600, inline, filename: asset.originalName });
  } catch (err: any) {
    fail(res, err, '[attachments/downloadUrl]');
  }
}

export async function deleteAttachment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const asset = await FileAsset.findOne({ _id: req.params.fileId, workspaceId, status: { $ne: 'deleted' } });
    if (!asset || !belongsToProject(asset, req.params.id)) { res.status(404).json({ message: 'File not found' }); return; }
    if (!(await findVisibleProject(req, workspaceId, String(req.params.id)))) { res.status(404).json({ message: 'File not found' }); return; }

    const actor = currentActor(req);
    let allowed = String(asset.uploadedBy) === String(actor.id) || (req as any).accountType !== 'member';
    if (!allowed && (asset as any).projectId) {
      const project = await findVisibleProject(req, workspaceId, String((asset as any).projectId));
      allowed = !!project && await canWriteProject(req, project, 'manage');
    }
    if (!allowed) { res.status(403).json({ message: 'Only the uploader, a project manager or an admin can delete this file' }); return; }

    // Delete the OBJECT as well as the record — a soft delete that leaves the
    // bytes means you keep paying for storage nobody can see.
    try { await deleteObject(asset.key); } catch (e) { console.error('[attachments/delete] S3 delete failed', e); }

    asset.status = 'deleted';
    asset.deletedAt = new Date();
    asset.deletedBy = actor.id;
    asset.deletedByModel = actor.model;
    await asset.save();

    if (asset.module === 'taskAttachment' && asset.entityId) {
      const count = await FileAsset.countDocuments({ entityId: asset.entityId, module: 'taskAttachment', status: 'confirmed' });
      // Derived counter: must not bump updatedAt (the optimistic-lock version).
      await Task.updateOne({ _id: asset.entityId }, { attachmentCount: count }, { timestamps: false });
    }

    res.json({ message: 'File deleted', freedBytes: asset.sizeBytes });
  } catch (err: any) {
    fail(res, err, '[attachments/delete]');
  }
}

// ─── COMMENT ATTACHMENTS (upload-then-claim) ────────────────────────────────

/**
 * A file dragged into a comment box is uploaded BEFORE the comment exists, so
 * there's no entityId to stamp it with. It's created unclaimed, and
 * POST /api/comments claims it. The fileCleanup cron reaps anything never
 * claimed — otherwise the storage quota silently fills with files nobody can
 * see.
 */
export async function commentUploadUrl(req: Request, res: Response): Promise<void> {
  try {
    const { projectId } = req.body ?? {};
    let resolvedProject = null;
    if (projectId) {
      resolvedProject = await findVisibleProject(req, (req as any).workspaceId, String(projectId));
      if (!resolvedProject) { res.status(404).json({ message: 'Project not found' }); return; }
    }
    await issueUploadUrl(req, res, {
      module: 'commentAttachment',
      entityId: null,
      projectId: resolvedProject?._id ?? null,
    });
  } catch (err: any) {
    fail(res, err, '[attachments/commentUploadUrl]');
  }
}

export async function commentConfirmUpload(req: Request, res: Response): Promise<void> {
  try {
    const own = await FileAsset.exists({ _id: req.params.fileId, workspaceId: (req as any).workspaceId, module: 'commentAttachment', uploadedBy: currentActor(req).id });
    if (!own) { res.status(404).json({ message: 'No pending upload with that id' }); return; }
    await confirmUpload(req, res, String(req.params.fileId), null);
    if (res.headersSent) return;
    const asset = await FileAsset.findById(req.params.fileId).lean();
    res.json({
      file: asset,
      note: 'Unclaimed until a comment references it. Unclaimed uploads are cleaned up after 7 days.',
    });
  } catch (err: any) {
    fail(res, err, '[attachments/commentConfirm]');
  }
}

// ─── STORAGE USAGE ──────────────────────────────────────────────────────────

export async function storageUsage(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const plan = await getPlanForWorkspace(workspaceId);

    const [byModule, byProject, total] = await Promise.all([
      FileAsset.aggregate([
        { $match: { workspaceId: new mongoose.Types.ObjectId(String(workspaceId)), status: 'confirmed' } },
        { $group: { _id: '$module', bytes: { $sum: '$sizeBytes' }, count: { $sum: 1 } } },
        { $sort: { bytes: -1 } },
      ]),
      FileAsset.aggregate([
        { $match: { workspaceId: new mongoose.Types.ObjectId(String(workspaceId)), status: 'confirmed', projectId: { $ne: null } } },
        { $group: { _id: '$projectId', bytes: { $sum: '$sizeBytes' }, count: { $sum: 1 } } },
        { $sort: { bytes: -1 } },
        { $limit: 20 },
      ]),
      usedBytes(workspaceId),
    ]);

    const projects = await Project.find({ _id: { $in: byProject.map((p) => p._id) } }).select('name key').lean();
    const projectById = new Map(projects.map((p) => [String(p._id), p]));

    res.json({
      usedBytes: total,
      limitBytes: plan.storageBytes,
      usedPct: plan.storageBytes ? Math.round((total / plan.storageBytes) * 100) : null,
      byModule: byModule.map((m) => ({ module: m._id, bytes: m.bytes, files: m.count })),
      byProject: byProject.map((p) => ({
        projectId: p._id,
        project: projectById.get(String(p._id)) || null,
        bytes: p.bytes, files: p.count,
      })),
    });
  } catch (err: any) {
    fail(res, err, '[attachments/usage]');
  }
}