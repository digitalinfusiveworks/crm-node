import { Request, Response } from 'express';
import mongoose from 'mongoose';
import BlogAuthor from '../models/BlogAuthor';
import BlogPost from '../models/BlogPost';
import { validateFileUpload } from '../config/fileUploads';
import {
  buildObjectKey,
  getPresignedUploadUrl,
  getPresignedDownloadUrl,
  headObject,
  deleteObject,
} from '../services/s3Service';


const PLATFORM_SEGMENT = 'platform';


export async function resolveAvatarUrl(author: { avatarKey?: string | null; avatarUrl?: string | null }): Promise<string | null> {
  if (!author.avatarKey) return author.avatarUrl || null;
  try {
    return await getPresignedDownloadUrl({ key: author.avatarKey });
  } catch (err) {
    console.error('[blogAuthor/resolveAvatarUrl]', err);
    return author.avatarUrl || null;
  }
}


// Public pages use a long-lived link (default S3 links last only 10 minutes, which breaks any cached response).
// The same link is reused for a few hours so repeated responses stay identical and browser/CDN caches work.
const PUBLIC_AVATAR_TTL_SECONDS = 24 * 60 * 60;
const PUBLIC_AVATAR_REUSE_MS = 6 * 60 * 60 * 1000;
const publicAvatarCache = new Map<string, { url: string; until: number }>();
export function __clearPublicAvatarCache(): void { publicAvatarCache.clear(); }

export async function resolvePublicAvatarUrl(author: { avatarKey?: string | null; avatarUrl?: string | null }): Promise<string | null> {
  if (!author.avatarKey) return author.avatarUrl || null;
  const hit = publicAvatarCache.get(author.avatarKey);
  if (hit && hit.until > Date.now()) return hit.url;
  try {
    const url = await getPresignedDownloadUrl({ key: author.avatarKey, expiresInSeconds: PUBLIC_AVATAR_TTL_SECONDS });
    if (publicAvatarCache.size >= 500) publicAvatarCache.clear();
    publicAvatarCache.set(author.avatarKey, { url, until: Date.now() + PUBLIC_AVATAR_REUSE_MS });
    return url;
  } catch (err) {
    console.error('[blogAuthor/resolvePublicAvatarUrl]', err);
    return author.avatarUrl || null;
  }
}


async function assertValidAvatarUpload(key: string): Promise<void> {
  const head = await headObject(key);
  if (!head) throw 'Avatar upload not found in S3 yet — make sure the upload completed';
  const validationError = validateFileUpload('avatar', head.contentType || '', head.sizeBytes);
  if (validationError) throw validationError;
}


export async function adminRequestAvatarUploadUrl(req: Request, res: Response): Promise<void> {
  try {
    const { entityId, fileName, mimeType, sizeBytes } = req.body;
    if (!fileName || !mimeType || typeof sizeBytes !== 'number') {
      res.status(400).json({ message: 'fileName, mimeType and sizeBytes are required' });
      return;
    }

    const validationError = validateFileUpload('avatar', mimeType, sizeBytes);
    if (validationError) {
      res.status(400).json({ message: validationError });
      return;
    }

    const key = buildObjectKey({ workspaceId: PLATFORM_SEGMENT, module: 'avatar', entityId: entityId || null, fileName });
    const uploadUrl = await getPresignedUploadUrl({ key, contentType: mimeType });

    res.status(201).json({ uploadUrl, key, expiresIn: 300 });
  } catch (err) {
    console.error('[blogAuthor/requestAvatarUploadUrl]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/blog/admin/authors — list all, with a live post count per author
export async function adminListAuthors(_req: Request, res: Response): Promise<void> {
  try {
    const authors = await BlogAuthor.find().sort({ name: 1 }).lean();
    const counts = await BlogPost.aggregate([
      { $match: { author: { $ne: null } } },
      { $group: { _id: '$author', count: { $sum: 1 } } },
    ]);
    const countMap: Record<string, number> = {};
    counts.forEach((c) => { countMap[String(c._id)] = c.count; });

    const withCounts = await Promise.all(authors.map(async (a) => ({
      ...a,
      avatarUrl: await resolveAvatarUrl(a),
      postCount: countMap[String(a._id)] || 0,
    })));
    res.json({ authors: withCounts });
  } catch (err: any) {
    console.error('[blogAuthor/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/blog/admin/authors  { name, position, avatarUrl?, avatarKey? }
export async function adminCreateAuthor(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { name, position, avatarUrl, avatarKey } = req.body;
    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }
    if (!position || !String(position).trim()) { res.status(400).json({ message: 'position is required' }); return; }

    const exists = await BlogAuthor.findOne({ name: name.trim() });
    if (exists) { res.status(409).json({ message: 'An author with that name already exists' }); return; }

    if (avatarKey) {
      try {
        await assertValidAvatarUpload(avatarKey);
      } catch (validationError) {
        res.status(400).json({ message: String(validationError) });
        return;
      }
    }

    const author = await BlogAuthor.create({
      name: name.trim(),
      position: position.trim(),
      avatarUrl: avatarKey ? undefined : (avatarUrl || undefined),
      avatarKey: avatarKey || undefined,
      createdBy: superAdminId,
    });
    res.status(201).json({ message: 'Author created', author: { ...author.toObject(), avatarUrl: await resolveAvatarUrl(author) } });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'An author with that name already exists' }); return; }
    console.error('[blogAuthor/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/blog/admin/authors/:id  { name?, position?, avatarUrl?, avatarKey? }
export async function adminUpdateAuthor(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { name, position, avatarUrl, avatarKey } = req.body;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    if (name !== undefined) {
      const dup = await BlogAuthor.findOne({ _id: { $ne: id }, name: String(name).trim() });
      if (dup) { res.status(409).json({ message: 'An author with that name already exists' }); return; }
    }

    const existing = await BlogAuthor.findById(id);
    if (!existing) { res.status(404).json({ message: 'Author not found' }); return; }

    const update: Record<string, any> = {};
    if (name !== undefined) update.name = String(name).trim();
    if (position !== undefined) update.position = String(position).trim();

    // Same three-way handling as Client.logoKey: undefined = untouched,
    // falsy = explicit removal, a string = replacing/setting.
    if (avatarKey !== undefined && avatarKey !== existing.avatarKey) {
      if (avatarKey) {
        try {
          await assertValidAvatarUpload(avatarKey);
        } catch (validationError) {
          res.status(400).json({ message: String(validationError) });
          return;
        }
      }
      if (existing.avatarKey) {
        try { await deleteObject(existing.avatarKey); } catch (err) { console.error('[blogAuthor/update] old avatar cleanup failed', err); }
      }
      update.avatarKey = avatarKey || null;
      update.avatarUrl = avatarKey ? null : (avatarUrl || undefined);
    } else if (avatarUrl !== undefined && !existing.avatarKey) {
      // Legacy path: no key ever set on this author, so the raw URL field
      // is still the source of truth.
      update.avatarUrl = avatarUrl;
    }

    const author = await BlogAuthor.findByIdAndUpdate(id, update, { returnDocument: 'after' });
    if (!author) { res.status(404).json({ message: 'Author not found' }); return; }
    res.json({ message: 'Author updated', author: { ...author.toObject(), avatarUrl: await resolveAvatarUrl(author) } });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'An author with that name already exists' }); return; }
    console.error('[blogAuthor/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/blog/admin/authors/:id
export async function adminDeleteAuthor(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const inUse = await BlogPost.countDocuments({ author: id });
    if (inUse > 0) {
      res.status(409).json({ message: `${inUse} post(s) still use this author. Reassign them first.` });
      return;
    }

    const author = await BlogAuthor.findByIdAndDelete(id);
    if (!author) { res.status(404).json({ message: 'Author not found' }); return; }
    if (author.avatarKey) {
      try { await deleteObject(author.avatarKey); } catch (err) { console.error('[blogAuthor/delete] avatar cleanup failed', err); }
    }
    res.json({ message: 'Author deleted' });
  } catch (err: any) {
    console.error('[blogAuthor/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}