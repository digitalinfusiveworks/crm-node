import { Request, Response } from 'express';
import FileAsset from '../models/FileAsset';
import { isFileModule, validateFileUpload, FileModule } from '../config/fileUploads';
import {
  buildObjectKey,
  getBucketName,
  getPresignedUploadUrl,
  getPresignedDownloadUrl,
  headObject,
  deleteObject,
} from '../services/s3Service';
import { canAccessIdentityFile, isPreviewableMime } from '../services/identityFileAccess';
import { canSeeProjectFile, deleteRefusal, isOwnerOrAdmin, isUploader } from '../services/fileAccess';

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  const accountType = (req as any).accountType;
  return {
    id: (req as any).userId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
  };
}

// ─── Request an upload URL ───────────────────────────────────────────────────
// POST /api/files/upload-url
// Body: { module, entityId?, fileName, mimeType, sizeBytes }
// Validates the file against the module's allow-list, records a `pending`
// FileAsset, and returns a short-lived presigned PUT URL the client uploads
// directly to S3 with (Express never sees the file body).
export async function requestUploadUrl(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { entityId, fileName, mimeType, sizeBytes } = req.body;
    // The web app sends the snake_case name for identity scans; store the canonical one so
    // the identity-document access rules apply to it.
    const module = req.body.module === 'identity_document' ? 'identityDocument' : req.body.module;

    if (module === 'brandAsset') { res.status(403).json({code:'FORBIDDEN',message:'Use the Brand Assets upload flow.'}); return; }
    if (module === 'contractDocument') { res.status(403).json({code:'FORBIDDEN',message:'Use the authorized Contracts & Proposals upload flow.'}); return; }
    if (!module || !fileName || !mimeType || typeof sizeBytes !== 'number') {
      res.status(400).json({ message: 'module, fileName, mimeType and sizeBytes are required' });
      return;
    }
    if (!isFileModule(module)) {
      res.status(400).json({ message: `Unknown file module: ${module}` });
      return;
    }

    const validationError = validateFileUpload(module as FileModule, mimeType, sizeBytes);
    if (validationError) {
      res.status(400).json({ message: validationError });
      return;
    }

    const key = buildObjectKey({ workspaceId: String(workspaceId), module, entityId, fileName });
    const actor = currentActor(req);

    const fileAsset = await FileAsset.create({
      workspaceId,
      module,
      entityId: entityId || null,
      bucket: getBucketName(),
      key,
      originalName: fileName,
      mimeType,
      sizeBytes,
      uploadedBy: actor.id,
      uploadedByModel: actor.model,
      status: 'pending',
    });

    const uploadUrl = await getPresignedUploadUrl({ key, contentType: mimeType });

    res.status(201).json({ fileId: fileAsset._id, uploadUrl, key, expiresIn: 300 });
  } catch (err) {
    console.error('[files/requestUploadUrl]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Confirm an upload ────────────────────────────────────────────────────────
// POST /api/files/:id/confirm
// Called by the client after the presigned PUT succeeds. Never trusts what
// the client claims — HEADs the object in S3 and records the real size/type.
export async function confirmUpload(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const fileAsset = await FileAsset.findOne({ _id: req.params.id, workspaceId, status: { $ne: 'deleted' } });
    if (!fileAsset) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    if (fileAsset.module === 'brandAsset') { res.status(403).json({code:'FORBIDDEN',message:'Use the Brand Assets module to access this protected file.'}); return; }
    if (fileAsset.module === 'contractDocument') { res.status(403).json({code:'FORBIDDEN',message:'Confirm this upload from its contract document.'}); return; }
    // Confirming can also remove an invalid upload, so it is for the uploader (or owner / admin) only.
    if (!isUploader(req, fileAsset) && !(await isOwnerOrAdmin(req))) {
      res.status(403).json({ message: 'Only the person who uploaded this file can confirm it' });
      return;
    }
    const head = await headObject(fileAsset.key);
    if (!head) {
      res.status(400).json({ message: 'Upload not found in S3 yet — make sure the PUT to uploadUrl completed' });
      return;
    }

    const validationError = validateFileUpload(
      fileAsset.module as FileModule,
      head.contentType || fileAsset.mimeType,
      head.sizeBytes
    );
    if (validationError) {
      // Uploaded object doesn't actually satisfy the module's rules (e.g. the
      // client lied about content-type/size beforehand) — remove it rather
      // than leaving a confirmed-but-invalid file on record.
      await deleteObject(fileAsset.key);
      await fileAsset.deleteOne();
      res.status(400).json({ message: validationError });
      return;
    }

    fileAsset.sizeBytes = head.sizeBytes;
    if (head.contentType) fileAsset.mimeType = head.contentType;
    fileAsset.status = 'confirmed';
    await fileAsset.save();

    res.json({ message: 'Upload confirmed', file: fileAsset });
  } catch (err) {
    console.error('[files/confirmUpload]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── List files ───────────────────────────────────────────────────────────────
// GET /api/files?module=&entityId=
export async function listFiles(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { module, entityId } = req.query;

    const filter: Record<string, any> = { workspaceId, status: 'confirmed', $and: [{module: {$nin:['contractDocument','brandAsset']}}] };
    if (module) filter.module = module;
    if (entityId) filter.entityId = entityId;

    const all = await FileAsset.find(filter).sort({ createdAt: -1 }).lean();
    // Other people's identity documents and files of projects you cannot open are not even listed.
    const seen = new Map<string, Promise<boolean>>();
    const visible = await Promise.all(all.map((f: any) => {
      if (f.module === 'identityDocument') return canAccessIdentityFile(req, f);
      if (!f.projectId) return true;
      const id = String(f.projectId);
      if (!seen.has(id)) seen.set(id, canSeeProjectFile(req, f));
      return seen.get(id)!;
    }));
    res.json({ files: all.filter((_, i) => visible[i]) });
  } catch (err) {
    console.error('[files/listFiles]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Get a fresh download / preview URL ──────────────────────────────────────
// GET /api/files/:id/url             -> link that DOWNLOADS the file (default, unchanged)
// GET /api/files/:id/url?preview=1   -> link that shows the file IN THE BROWSER, for images
//                                       and PDFs only. Any other type falls back to a download
//                                       link and says so (`previewable: false`).
export async function getDownloadUrl(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const fileAsset = await FileAsset.findOne({ _id: req.params.id, workspaceId, status: 'confirmed' });
    if (!fileAsset) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    if (fileAsset.module === 'brandAsset') { res.status(403).json({code:'FORBIDDEN',message:'Use the Brand Assets module to access this protected file.'}); return; }
    if (fileAsset.module === 'contractDocument') { res.status(403).json({code:'FORBIDDEN',message:'Open this file from its contract document.'}); return; }

    // Identity documents (PAN, Aadhaar ...) are only for the employee, the owner and their reviewers.
    if (fileAsset.module === 'identityDocument' && !(await canAccessIdentityFile(req, fileAsset))) {
      res.status(403).json({ message: "You don't have permission to view this document" });
      return;
    }

    if (!(await canSeeProjectFile(req, fileAsset))) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    const wantsPreview = req.query.preview === '1' || req.query.preview === 'true';
    const previewable = isPreviewableMime(fileAsset.mimeType);
    const inline = wantsPreview && previewable;

    const url = await getPresignedDownloadUrl(
      inline
        ? { key: fileAsset.key, previewMimeType: fileAsset.mimeType }
        : { key: fileAsset.key, downloadFileName: fileAsset.originalName },
    );

    res.json({
      url,
      expiresIn: 600,
      previewable,
      inline,
      mimeType: fileAsset.mimeType,
      fileName: fileAsset.originalName,
    });
  } catch (err) {
    console.error('[files/getDownloadUrl]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Delete a file ─────────────────────────────────────────────────────────────
// DELETE /api/files/:id
export async function deleteFile(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const fileAsset = await FileAsset.findOne({ _id: req.params.id, workspaceId, status: { $ne: 'deleted' } });
    if (!fileAsset) {
      res.status(404).json({ message: 'File not found' });
      return;
    }

    if (fileAsset.module === 'brandAsset') { res.status(403).json({code:'FORBIDDEN',message:'Use the Brand Assets module to access this protected file.'}); return; }
    if (fileAsset.module === 'contractDocument') { res.status(403).json({code:'FORBIDDEN',message:'Contract files are retained with their document versions.'}); return; }
    const refusal = await deleteRefusal(req, fileAsset);
    if (refusal) { res.status(403).json({ message: refusal }); return; }

    await deleteObject(fileAsset.key);
    const actor = currentActor(req);
    fileAsset.status = 'deleted';
    fileAsset.deletedAt = new Date();
    fileAsset.deletedBy = actor.id;
    fileAsset.deletedByModel = actor.model;
    await fileAsset.save();

    res.json({ message: 'File deleted' });
  } catch (err) {
    console.error('[files/deleteFile]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
