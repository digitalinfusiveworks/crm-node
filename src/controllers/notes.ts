import { Request, Response } from 'express';
import sanitizeHtml from 'sanitize-html';
import Note, { NOTE_COLORS } from '../models/Note';
import { sendErrorResponse } from '../utils/errorResponse';
import { currentActor } from '../services/projectHelpers';

export const MAX_NOTES = 2000;
export const MAX_NOTE_BYTES = 200 * 1024;
const PAGE_SIZE = 50;

/** Every query goes through this: workspace AND owner, taken from the token only. */
const mine = (req: Request) => ({ workspaceId: (req as any).workspaceId, ownerId: currentActor(req).id });
const notFound = (res: Response) => { res.status(404).json({ message: 'Note not found' }); };
const bad = (res: Response, field: string, message: string) => { res.status(400).json({ message, field }); };

/** The only markup a note can hold: the editor's toolbar (headings, emphasis, lists, checklists, links). */
export function cleanNoteHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: ['h1', 'h2', 'h3', 'p', 'div', 'br', 'b', 'strong', 'i', 'em', 'u', 's', 'ul', 'ol', 'li', 'a', 'blockquote', 'span'],
    allowedAttributes: { a: ['href', 'target', 'rel'], ul: ['data-checklist'], li: ['data-checked'] },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    transformTags: { a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' }) },
  });
}

export function noteText(html: string): string {
  const spaced = html.replace(/<\/?(p|div|li|h[1-6]|blockquote|ul|ol)\b[^>]*>|<br\s*\/?>/gi, ' $& ');
  return sanitizeHtml(spaced, { allowedTags: [], allowedAttributes: {} })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Validates the editable fields present in the body. Returns null after answering with an error. */
function readFields(req: Request, res: Response): Record<string, any> | null {
  const body = req.body ?? {};
  const out: Record<string, any> = {};
  if (body.title !== undefined) {
    if (typeof body.title !== 'string' || body.title.length > 200) { bad(res, 'title', 'Title can be up to 200 characters'); return null; }
    out.title = body.title.trim();
  }
  if (body.contentHtml !== undefined) {
    if (typeof body.contentHtml !== 'string') { bad(res, 'contentHtml', 'contentHtml must be text'); return null; }
    const tooLarge = () => { res.status(413).json({ message: 'Note is larger than 200 KB', code: 'NOTE_TOO_LARGE' }); return null; };
    if (Buffer.byteLength(body.contentHtml, 'utf8') > MAX_NOTE_BYTES) return tooLarge();
    out.contentHtml = cleanNoteHtml(body.contentHtml);
    if (Buffer.byteLength(out.contentHtml, 'utf8') > MAX_NOTE_BYTES) return tooLarge();
    out.plainText = noteText(out.contentHtml);
  }
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || body.tags.some((t: unknown) => typeof t !== 'string')) { bad(res, 'tags', 'tags must be a list of words'); return null; }
    const tags = [...new Set((body.tags as string[]).map((t) => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean))];
    if (tags.length > 10 || tags.some((t) => t.length > 30)) { bad(res, 'tags', 'Up to 10 tags of 30 characters each'); return null; }
    out.tags = tags;
  }
  if (body.color !== undefined) {
    if (!NOTE_COLORS.includes(body.color)) { bad(res, 'color', `Colour must be one of: ${NOTE_COLORS.join(', ')}`); return null; }
    out.color = body.color;
  }
  if (body.pinned !== undefined) out.pinned = body.pinned === true;
  if (body.archived !== undefined) out.archived = body.archived === true;
  return out;
}

export async function listNotes(req: Request, res: Response): Promise<void> {
  try {
    const view = String(req.query.view || 'active');
    if (!['active', 'archived', 'trash'].includes(view)) { bad(res, 'view', 'view must be active, archived or trash'); return; }
    const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
    const filter: Record<string, any> = { ...mine(req), isDeleted: view === 'trash' };
    if (view !== 'trash') filter.archived = view === 'archived';
    if (typeof req.query.tag === 'string' && req.query.tag) filter.tags = req.query.tag.toLowerCase();
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ title: rx }, { plainText: rx }];
    }
    const sort: Record<string, 1 | -1> = view === 'trash' ? { deletedAt: -1 } : { pinned: -1, updatedAt: -1 };
    const [docs, total, tags] = await Promise.all([
      Note.find(filter).sort(sort).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).select('-contentHtml').lean(),
      Note.countDocuments(filter),
      Note.find({ ...mine(req), isDeleted: false }).distinct('tags'),
    ]);
    const notes = docs.map(({ plainText, ...n }) => ({ ...n, preview: (plainText || '').slice(0, 160) }));
    res.json({ notes, total, page, limit: PAGE_SIZE, tags: (tags as string[]).sort() });
  } catch (err) {
    sendErrorResponse(res, err, '[notes/list]');
  }
}

export async function getNote(req: Request, res: Response): Promise<void> {
  try {
    const note = await Note.findOne({ ...mine(req), _id: req.params.id }).select('-plainText').lean();
    if (!note) return notFound(res);
    res.json({ note });
  } catch (err) {
    sendErrorResponse(res, err, '[notes/get]');
  }
}

export async function createNote(req: Request, res: Response): Promise<void> {
  try {
    const fields = readFields(req, res);
    if (!fields) return;
    if (await Note.countDocuments({ ...mine(req), isDeleted: false }) >= MAX_NOTES) {
      res.status(409).json({ message: `You have ${MAX_NOTES.toLocaleString('en-IN')} notes`, code: 'NOTE_LIMIT' });
      return;
    }
    const note = await Note.create({ ...fields, ...mine(req), ownerModel: currentActor(req).model });
    res.status(201).json({ note });
  } catch (err) {
    sendErrorResponse(res, err, '[notes/create]');
  }
}

export async function updateNote(req: Request, res: Response): Promise<void> {
  try {
    const fields = readFields(req, res);
    if (!fields) return;
    const filter: Record<string, any> = { ...mine(req), _id: req.params.id, isDeleted: false };

    // Only a change to what the person wrote moves updatedAt. Pinning or
    // recolouring must not make an open editor elsewhere look out of date.
    const writes = ['title', 'contentHtml', 'tags'].some((k) => fields[k] !== undefined);
    let expected: Date | null = null;
    if (writes && req.body?.expectedUpdatedAt !== undefined) {
      expected = new Date(req.body.expectedUpdatedAt);
      if (Number.isNaN(expected.getTime())) { bad(res, 'expectedUpdatedAt', 'expectedUpdatedAt is not a date'); return; }
      filter.updatedAt = expected;
    }

    // The check and the write are one operation, so two saves cannot both pass.
    const note = await Note.findOneAndUpdate(filter, { $set: fields }, { returnDocument: 'after', timestamps: writes }).select('-plainText').lean();
    if (note) { res.json({ note }); return; }

    const current = expected
      ? await Note.findOne({ ...mine(req), _id: req.params.id, isDeleted: false }).select('-plainText').lean()
      : null;
    if (!current) return notFound(res);
    res.status(409).json({ code: 'STALE_WRITE', message: 'This note was changed somewhere else', note: current });
  } catch (err) {
    sendErrorResponse(res, err, '[notes/update]');
  }
}

export async function trashNote(req: Request, res: Response): Promise<void> {
  try {
    const note = await Note.findOneAndUpdate(
      { ...mine(req), _id: req.params.id, isDeleted: false },
      { isDeleted: true, deletedAt: new Date() },
      { returnDocument: 'after', timestamps: false },
    );
    if (!note) return notFound(res);
    res.json({ ok: true });
  } catch (err) {
    sendErrorResponse(res, err, '[notes/delete]');
  }
}

export async function restoreNote(req: Request, res: Response): Promise<void> {
  try {
    if (await Note.countDocuments({ ...mine(req), isDeleted: false }) >= MAX_NOTES) {
      res.status(409).json({ message: `You have ${MAX_NOTES.toLocaleString('en-IN')} notes`, code: 'NOTE_LIMIT' });
      return;
    }
    const note = await Note.findOneAndUpdate(
      { ...mine(req), _id: req.params.id, isDeleted: true },
      { isDeleted: false, deletedAt: null },
      { returnDocument: 'after', timestamps: false },
    ).select('-plainText').lean();
    if (!note) return notFound(res);
    res.json({ note });
  } catch (err) {
    sendErrorResponse(res, err, '[notes/restore]');
  }
}

export async function deleteNoteForever(req: Request, res: Response): Promise<void> {
  try {
    const note = await Note.findOneAndDelete({ ...mine(req), _id: req.params.id, isDeleted: true });
    if (!note) return notFound(res);
    res.json({ ok: true });
  } catch (err) {
    sendErrorResponse(res, err, '[notes/purge]');
  }
}
