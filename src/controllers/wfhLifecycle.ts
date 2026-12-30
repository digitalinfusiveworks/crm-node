/** What happens to a WFH request after it is submitted: revoke, cancel, view, attach a file. */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import FileAsset from '../models/FileAsset';
import TeamMember from '../models/TeamMember';
import WFHRequest from '../models/WFHRequest';
import { createActivityNotification } from '../services/notificationService';
import { approvedPlaces, placesFor, audit, loadPolicy } from '../services/geofenceService';
import { buildObjectKey, getBucketName, getPresignedDownloadUrl, getPresignedUploadUrl, headObject } from '../services/s3Service';
import { validateFileUpload } from '../config/fileUploads';
import { sendErrorResponse } from '../utils/errorResponse';
import { todayISTDate } from '../utils/istDate';
import { approvesOwn, ownerPerson } from '../services/selfApproval';

interface Loaded { request: any; isRequester: boolean; canReview: boolean; isAdmin: boolean }

/** The request plus who the caller is to it. Answers 404 itself; anyone unrelated also gets 404. */
async function load(req: Request, res: Response): Promise<Loaded | null> {
  const userId = String((req as any).userId);
  const workspaceId = String((req as any).workspaceId);
  const accountType = (req as any).accountType;
  const request: any = mongoose.isValidObjectId(req.params.id)
    ? await WFHRequest.findOne({ _id: req.params.id, workspaceId }).select('+history')
    : null;
  if (!request) { res.status(404).json({ message: 'WFH request not found' }); return null; }

  const isRequester = String(request.requestedBy) === userId;
  let isAdmin = accountType === 'owner';
  if (!isAdmin) {
    const me: any = await TeamMember.findById(userId).select('role').populate('role', 'accessLevel');
    isAdmin = me?.role?.accessLevel === 'Admin';
  }
  const assigned = String(request.reviewerId ?? '') === userId && request.reviewerModel === (accountType === 'owner' ? 'User' : 'TeamMember');
  const canReview = !isRequester && (isAdmin || assigned); // never your own
  if (!isRequester && !canReview) { res.status(404).json({ message: 'WFH request not found' }); return null; }
  return { request, isRequester, canReview, isAdmin };
}

const reviewerOnly = (l: Loaded, res: Response): boolean => {
  if (l.canReview) return true;
  res.status(403).json({ code: 'UNAUTHORIZED_APPROVER', message: 'You are not authorized to review this request' });
  return false;
};

export async function logWfhHistory(requestId: any, userId: string, action: string, note?: string, remote?: unknown): Promise<void> {
  try {
    await WFHRequest.updateOne({ _id: requestId }, { $push: { history: { action, by: userId, at: new Date(), note, remote } } });
  } catch (err) { console.error('[wfh/history]', err); }
}

async function tell(req: Request, request: any, to: unknown, event: string, title: string, message: string): Promise<void> {
  try {
    await createActivityNotification({
      workspaceId: String(request.workspaceId), actorId: String((req as any).userId), baseRecipientIds: [String(to ?? '')],
      module: 'wfhRequest', entityId: String(request._id), event, title, message, link: `/dashboard/wfh?openId=${request._id}`,
    });
  } catch (err) { console.error('[wfh/notify]', err); }
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 500) : '');
const stillOpen = (request: any) => request.endDate >= todayISTDate();

// GET /api/attendance/wfh/:id/detail
export async function getWFHDetail(req: Request, res: Response): Promise<void> {
  try {
    const l = await load(req, res);
    if (!l) return;
    const requesterId = String(l.request.requestedBy);
    await l.request.populate([{ path: 'requestedBy', select: 'name email' }, { path: 'reviewerId', select: 'name email' }]);
    const wfhRequest = requesterId === String(l.request.workspaceId)
      ? { ...(l.request.toObject?.() ?? l.request), requestedBy: await ownerPerson(requesterId) }
      : l.request;
    const attachment: any = l.request.attachmentId
      ? await FileAsset.findOne({ _id: l.request.attachmentId, status: 'confirmed' }).select('originalName mimeType sizeBytes')
      : null;
    const { policy } = await loadPolicy(String(l.request.workspaceId));
    res.json({
      wfhRequest, attachment, canReview: l.canReview, isRequester: l.isRequester,
      wfhGeofencing: policy.wfhEnabled,
      places: policy.wfhEnabled && l.canReview
        ? placesFor(l.request, await approvedPlaces(requesterId, String(l.request.workspaceId)))
        : [],
    });
  } catch (err) { sendErrorResponse(res, err, '[wfh/detail]'); }
}

// PATCH /api/attendance/wfh/:id/revoke { reason }
export async function revokeWFH(req: Request, res: Response): Promise<void> {
  try {
    const l = await load(req, res);
    if (!l || !reviewerOnly(l, res)) return;
    const reason = text(req.body?.reason);
    if (!reason) { res.status(400).json({ message: 'Give a reason for revoking this approval' }); return; }
    if (l.request.status !== 'approved' || !stillOpen(l.request)) { res.status(409).json({ message: 'Only a current or upcoming approval can be revoked' }); return; }

    l.request.status = 'revoked';
    l.request.cancellationRequest = null;
    await l.request.save();
    const userId = String((req as any).userId);
    await logWfhHistory(l.request._id, userId, 'revoked', reason);
    await audit(String(l.request.workspaceId), userId, 'WFHRequest', { id: l.request._id, status: 'approved' }, { status: 'revoked', reason }, req);
    await tell(req, l.request, l.request.requestedBy, 'revoked', 'WFH approval revoked', `Your work-from-home approval was revoked: ${reason}`);
    res.json({ message: 'WFH approval revoked', wfhRequest: l.request });
  } catch (err) { sendErrorResponse(res, err, '[wfh/revoke]'); }
}

// PATCH /api/attendance/wfh/:id/cancel-request { reason }  — the approval stands until the approver agrees
export async function requestWFHCancellation(req: Request, res: Response): Promise<void> {
  try {
    const l = await load(req, res);
    if (!l) return;
    if (!l.isRequester) { res.status(403).json({ message: 'Only the person who asked can request cancellation' }); return; }
    const reason = text(req.body?.reason);
    if (!reason) { res.status(400).json({ message: 'Give a reason for cancelling' }); return; }
    if (l.request.status !== 'approved' || !stillOpen(l.request)) { res.status(409).json({ message: 'Only a current or upcoming approval can be cancelled' }); return; }
    if (l.request.cancellationRequest) { res.status(409).json({ message: 'Cancellation has already been requested' }); return; }

    // The owner and Admins decide their own, so there is nobody to wait for.
    const userId = String((req as any).userId);
    if (await approvesOwn(userId, (req as any).accountType)) {
      l.request.status = 'cancelled';
      await l.request.save();
      await logWfhHistory(l.request._id, userId, 'cancelled', reason);
      res.json({ message: 'WFH cancelled', wfhRequest: l.request });
      return;
    }

    l.request.cancellationRequest = { reason, requestedAt: new Date() };
    await l.request.save();
    await logWfhHistory(l.request._id, String((req as any).userId), 'cancellation_requested', reason);
    await tell(req, l.request, l.request.reviewerId, 'cancellation-requested', 'WFH cancellation requested', `A team member asked to cancel approved WFH: ${reason}`);
    res.json({ message: 'Cancellation requested', wfhRequest: l.request });
  } catch (err) { sendErrorResponse(res, err, '[wfh/cancelRequest]'); }
}

// PATCH /api/attendance/wfh/:id/cancellation { approve: boolean, note }
export async function decideWFHCancellation(req: Request, res: Response): Promise<void> {
  try {
    const l = await load(req, res);
    if (!l || !reviewerOnly(l, res)) return;
    if (!l.request.cancellationRequest) { res.status(409).json({ message: 'There is no cancellation to decide' }); return; }
    const approve = req.body?.approve === true;
    const note = text(req.body?.note);
    if (!approve && !note) { res.status(400).json({ message: 'Give a reason for declining' }); return; }

    if (approve) l.request.status = 'cancelled';
    l.request.cancellationRequest = null;
    await l.request.save();
    await logWfhHistory(l.request._id, String((req as any).userId), approve ? 'cancelled' : 'cancellation_declined', note);
    await tell(req, l.request, l.request.requestedBy, approve ? 'cancelled' : 'cancellation-declined',
      approve ? 'WFH cancelled' : 'WFH cancellation declined',
      approve ? 'Your work-from-home approval has been cancelled' : `Your cancellation was declined: ${note}`);
    res.json({ message: approve ? 'WFH cancelled' : 'Cancellation declined', wfhRequest: l.request });
  } catch (err) { sendErrorResponse(res, err, '[wfh/cancellation]'); }
}

// POST /api/attendance/wfh/:id/attachment/upload-url { fileName, mimeType, sizeBytes }
export async function wfhAttachmentUploadUrl(req: Request, res: Response): Promise<void> {
  try {
    const l = await load(req, res);
    if (!l) return;
    if (!l.isRequester || l.request.status !== 'pending') { res.status(403).json({ message: 'A file can be added to your own pending request' }); return; }
    const { fileName, mimeType, sizeBytes } = req.body ?? {};
    if (!fileName || !mimeType || !(Number(sizeBytes) > 0)) { res.status(400).json({ message: 'fileName, mimeType and sizeBytes are required' }); return; }
    const invalid = validateFileUpload('wfhAttachment', String(mimeType), Number(sizeBytes));
    if (invalid) { res.status(400).json({ message: invalid }); return; }

    const workspaceId = String(l.request.workspaceId);
    const key = buildObjectKey({ workspaceId, module: 'wfhAttachment', entityId: String(l.request._id), fileName: String(fileName) });
    const asset = await FileAsset.create({
      workspaceId, module: 'wfhAttachment', entityId: l.request._id, bucket: getBucketName(), key,
      originalName: String(fileName), mimeType: String(mimeType), sizeBytes: Number(sizeBytes),
      uploadedBy: (req as any).userId, uploadedByModel: 'TeamMember', status: 'pending',
    });
    res.status(201).json({ fileId: asset._id, uploadUrl: await getPresignedUploadUrl({ key, contentType: String(mimeType) }) });
  } catch (err) { sendErrorResponse(res, err, '[wfh/attachmentUrl]'); }
}

// POST /api/attendance/wfh/:id/attachment/:fileId/confirm
export async function wfhAttachmentConfirm(req: Request, res: Response): Promise<void> {
  try {
    const l = await load(req, res);
    if (!l) return;
    if (!l.isRequester || l.request.status !== 'pending') { res.status(403).json({ message: 'A file can be added to your own pending request' }); return; }
    const asset: any = mongoose.isValidObjectId(req.params.fileId)
      ? await FileAsset.findOne({ _id: req.params.fileId, entityId: l.request._id, module: 'wfhAttachment', status: 'pending' })
      : null;
    if (!asset) { res.status(404).json({ message: 'No pending upload with that id' }); return; }
    const head = await headObject(asset.key);
    if (!head) { res.status(422).json({ message: 'The file has not arrived in storage yet' }); return; }
    const invalid = validateFileUpload('wfhAttachment', head.contentType || asset.mimeType, head.sizeBytes);
    if (invalid) { res.status(400).json({ message: invalid }); return; }
    asset.sizeBytes = head.sizeBytes;
    asset.status = 'confirmed';
    await asset.save();
    l.request.attachmentId = asset._id;
    await l.request.save();
    res.json({ message: 'File attached' });
  } catch (err) { sendErrorResponse(res, err, '[wfh/attachmentConfirm]'); }
}

// GET /api/attendance/wfh/:id/attachment
export async function wfhAttachmentDownload(req: Request, res: Response): Promise<void> {
  try {
    const l = await load(req, res);
    if (!l) return;
    const asset: any = l.request.attachmentId ? await FileAsset.findOne({ _id: l.request.attachmentId, status: 'confirmed' }) : null;
    if (!asset) { res.status(404).json({ message: 'No file attached' }); return; }
    res.json({ url: await getPresignedDownloadUrl({ key: asset.key, downloadFileName: asset.originalName }), fileName: asset.originalName });
  } catch (err) { sendErrorResponse(res, err, '[wfh/attachment]'); }
}
