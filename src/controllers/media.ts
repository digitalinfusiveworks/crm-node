import crypto from 'crypto';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import sharp from 'sharp';
import MediaAsset from '../models/MediaAsset';
import BlogPost from '../models/BlogPost';
import GlossaryTerm from '../models/GlossaryTerm';
import { deleteObject, getObjectBytes, putObject, s3Configured } from '../services/s3Service';

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const MAX_WIDTH = 1600;

/** The bucket is private, so images are served through this API at an address that never expires. */
export function mediaUrl(req: Request, id: unknown): string {
  const configured = process.env.API_PUBLIC_URL || process.env.API_BASE_URL || process.env.PUBLIC_API_URL;
  const base = (configured || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '').replace(/\/api$/, '');
  return `${base}/api/media/files/${id}.webp`;
}

const view = (req: Request, a: any) => ({
  _id: a._id, fileName: a.fileName, width: a.width, height: a.height, sizeBytes: a.sizeBytes,
  createdAt: a.createdAt, url: mediaUrl(req, a._id),
});

/** POST raw image bytes. The image is checked by decoding it, then resized and re-encoded as WebP. */
export async function adminUploadImage(req: Request, res: Response): Promise<void> {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      res.status(400).json({ message: 'Choose a JPG, PNG, WEBP or GIF image' }); return;
    }
    if (!s3Configured()) { res.status(503).json({ message: 'Image storage (S3) is not set up on the server' }); return; }

    let output: { data: Buffer; info: { width: number; height: number; pageHeight?: number } };
    try {
      const image = sharp(req.body, { animated: true, failOn: 'error', limitInputPixels: 40_000_000 });
      const meta = await image.metadata();
      if (!['jpeg', 'png', 'webp', 'gif'].includes(String(meta.format))) throw new Error('format');
      output = await image.rotate().resize({ width: MAX_WIDTH, withoutEnlargement: true }).webp({ quality: 82 })
        .toBuffer({ resolveWithObject: true });
    } catch {
      res.status(400).json({ message: 'That file is not a readable JPG, PNG, WEBP or GIF image' }); return;
    }

    // The same picture twice is refused. The fingerprint is of the file as uploaded.
    const contentHash = crypto.createHash('sha256').update(req.body).digest('hex');
    const duplicate: any = await MediaAsset.findOne({ contentHash }).lean();
    if (duplicate) {
      res.status(409).json({ message: `This photo is already in your image library as "${duplicate.fileName}". Choose it from the library instead of uploading it again.`, duplicate: true, image: view(req, duplicate) });
      return;
    }

    const fileName = String(req.query.fileName || 'image').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) || 'image';
    const key = `keywordsfly/platform/media/_/${crypto.randomUUID()}.webp`;
    await putObject({ key, body: output.data, contentType: 'image/webp' });
    const asset = await MediaAsset.create({
      key, fileName, contentHash, mimeType: 'image/webp', sizeBytes: output.data.length,
      width: output.info.width, height: output.info.pageHeight || output.info.height,
    });
    res.status(201).json({ image: view(req, asset) });
  } catch (err) {
    console.error('[media/upload]', err);
    res.status(500).json({ message: 'Upload failed. Please try again.' });
  }
}

export async function adminListImages(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(1, Math.min(1000, Number(req.query.page) || 1));
    const limit = 24;
    const [items, total] = await Promise.all([
      MediaAsset.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      MediaAsset.countDocuments(),
    ]);
    res.json({ images: items.map((a) => view(req, a)), total, page, limit });
  } catch (err) {
    console.error('[media/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

type DeleteOutcome = { status: 'deleted' | 'missing' | 'in_use'; fileName?: string; usedIn?: 'blog post' | 'glossary term' };

/** Remove one image from S3 and the library, unless a blog post or glossary term still shows it. */
async function deleteAsset(id: string): Promise<DeleteOutcome> {
  const asset = mongoose.isValidObjectId(id) ? await MediaAsset.findById(id).select('key fileName').lean() : null;
  if (!asset) return { status: 'missing' };

  const link = new RegExp(`/api/media/files/${id}\\.webp`);
  const filter = { $or: [{ 'coverImage.url': link }, { content: link }] };
  const [post, term] = await Promise.all([BlogPost.exists(filter), GlossaryTerm.exists(filter)]);
  if (post || term) return { status: 'in_use', fileName: asset.fileName, usedIn: post ? 'blog post' : 'glossary term' };

  await deleteObject(asset.key);
  await MediaAsset.deleteOne({ _id: id });
  return { status: 'deleted', fileName: asset.fileName };
}

/** Delete an image, unless a blog post or glossary term still shows it (that page would get a broken picture). */
export async function adminDeleteImage(req: Request, res: Response): Promise<void> {
  try {
    const outcome = await deleteAsset(String(req.params.id));
    if (outcome.status === 'missing') { res.status(404).json({ message: 'Image not found' }); return; }
    if (outcome.status === 'in_use') {
      res.status(409).json({ message: `This image is used in a ${outcome.usedIn}. Change it there first, then delete.` });
      return;
    }
    res.json({ message: 'Image deleted' });
  } catch (err) {
    console.error('[media/delete]', err);
    res.status(500).json({ message: 'Could not delete the image' });
  }
}

export const MAX_BULK_DELETE = 100;

/**
 * Delete many images at once. Images that a blog post / glossary term still shows are skipped (and
 * reported), the rest are deleted, so one in-use image never blocks the others.
 */
export async function adminBulkDeleteImages(req: Request, res: Response): Promise<void> {
  try {
    const raw = (req.body as { ids?: unknown })?.ids;
    if (!Array.isArray(raw) || raw.length === 0 || raw.some((id) => typeof id !== 'string')) {
      res.status(400).json({ message: 'Choose at least one image to delete' }); return;
    }
    const ids = [...new Set(raw as string[])];
    if (ids.length > MAX_BULK_DELETE) {
      res.status(400).json({ message: `You can delete up to ${MAX_BULK_DELETE} images at a time` }); return;
    }

    const deleted: string[] = [];
    const skipped: { id: string; fileName?: string; reason: string }[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try {
        const outcome = await deleteAsset(id);
        if (outcome.status === 'deleted') deleted.push(id);
        else if (outcome.status === 'in_use') skipped.push({ id, fileName: outcome.fileName, reason: `used in a ${outcome.usedIn}` });
        else skipped.push({ id, reason: 'not found' });
      } catch (err) {
        console.error('[media/bulk-delete]', id, err);
        failed.push(id);
      }
    }
    res.json({ deleted, skipped, failed });
  } catch (err) {
    console.error('[media/bulk-delete]', err);
    res.status(500).json({ message: 'Could not delete the images' });
  }
}

/** Public: the image bytes. Ids are never reused, so browsers and CDNs may keep them for a year. */
export async function publicGetImage(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id).replace(/\.webp$/, '');
    const asset = mongoose.isValidObjectId(id) ? await MediaAsset.findById(id).select('key mimeType').lean() : null;
    if (!asset) { res.status(404).json({ message: 'Image not found' }); return; }
    const bytes = await getObjectBytes(asset.key);
    // helmet's default is same-origin, which would stop cubigent.com from showing an image hosted on the API.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Type', asset.mimeType);
    res.send(bytes);
  } catch (err) {
    console.error('[media/get]', err);
    res.status(502).json({ message: 'Image is temporarily unavailable' });
  }
}
