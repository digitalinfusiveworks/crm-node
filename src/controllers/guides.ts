import { Request, Response } from 'express';
import mongoose from 'mongoose';
import GuideVideo, { GUIDE_LEVELS } from '../models/GuideVideo';
import GuideCategory from '../models/GuideCategory';
import { parseYouTubeId } from '../utils/youtube';

const PUBLIC_FIELDS = 'title description youtubeId category level duration featured createdAt';
const SORT = { featured: -1, order: 1, createdAt: -1 } as const;
const MAX_VIDEOS = 500;
const PUBLIC_PAGE_SIZE = 9;
const ADMIN_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const exactly = (name: string) => new RegExp(`^${escapeRegex(name)}$`, 'i');

/** `?page=` and `?limit=` as safe whole numbers. */
function pageParams(query: any, defaultLimit: number): { page: number; limit: number } {
  const num = (v: unknown) => (typeof v === 'string' ? Math.floor(Number(v)) : NaN);
  const page = num(query.page);
  const limit = num(query.limit);
  return {
    page: Number.isFinite(page) ? Math.min(1000, Math.max(1, page)) : 1,
    limit: Number.isFinite(limit) ? Math.min(MAX_PAGE_SIZE, Math.max(1, limit)) : defaultLimit,
  };
}
const textParam = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** A category name as typed by an admin: 2-40 characters, no angle brackets. */
function readCategoryName(raw: unknown): { name: string } | { error: string } {
  if (typeof raw !== 'string') return { error: 'Type a category name' };
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name.length < 2) return { error: 'The category name needs at least 2 characters' };
  if (name.length > 40) return { error: 'The category name can be at most 40 characters' };
  if (/[<>]/.test(name)) return { error: 'The category name cannot contain < or >' };
  return { name };
}

/** Makes sure a category exists (a video saved with a new name creates it). */
async function ensureCategory(name: string): Promise<void> {
  await GuideCategory.updateOne({ nameKey: name.toLowerCase() }, { $setOnInsert: { name, nameKey: name.toLowerCase() } }, { upsert: true });
}

type Fields = Record<string, unknown>;

/** Validates the fields that were sent. `creating` also requires the title and the video. */
function readFields(body: any, creating: boolean): { data: Fields } | { error: string; field: string } {
  const data: Fields = {};
  const text = (field: string, max: number): { error: string; field: string } | null => {
    if (body[field] === undefined) return null;
    if (typeof body[field] !== 'string') return { error: `${field} must be text`, field };
    const value = body[field].trim();
    if (value.length > max) return { error: `${field} can be at most ${max} characters`, field };
    data[field] = value;
    return null;
  };
  for (const [field, max] of [['title', 150], ['description', 1000], ['category', 40], ['duration', 10]] as const) {
    const problem = text(field, max);
    if (problem) return problem;
  }
  if ((creating || body.title !== undefined) && !data.title) return { error: 'Title is required', field: 'title' };
  if (data.category === '') data.category = 'Getting Started';
  if (data.duration && !/^(\d{1,2}:)?[0-5]?\d:[0-5]\d$/.test(String(data.duration))) {
    return { error: 'Duration must look like 7:24 or 1:02:30', field: 'duration' };
  }
  if (creating || body.video !== undefined) {
    const id = parseYouTubeId(body.video);
    if (!id) return { error: 'Paste a YouTube link or embed code', field: 'video' };
    data.youtubeId = id;
  }
  if (body.level !== undefined) {
    if (!GUIDE_LEVELS.includes(body.level)) return { error: 'Unknown level', field: 'level' };
    data.level = body.level;
  }
  for (const field of ['published', 'featured'] as const) {
    if (body[field] !== undefined) data[field] = body[field] === true;
  }
  if (body.order !== undefined) {
    const order = Number(body.order);
    if (!Number.isInteger(order) || order < 0 || order > 9999) return { error: 'Order must be a whole number from 0 to 9999', field: 'order' };
    data.order = order;
  }
  return { data };
}

/** Only one video is featured at a time. */
async function keepOneFeatured(id: mongoose.Types.ObjectId | string): Promise<void> {
  await GuideVideo.updateMany({ _id: { $ne: id }, featured: true }, { $set: { featured: false } });
}

/**
 * Without any query string: every published video (up to 500), as before.
 * With ?page / ?limit / ?category / ?q: one page, plus `featured` (only when not searching and not ?featured=0),
 * the total, and the topics that have videos. A split-out featured video is not repeated in the page.
 */
export async function publicListGuides(req: Request, res: Response): Promise<void> {
  try {
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    const q = req.query;
    if (q.page === undefined && q.limit === undefined && q.category === undefined && q.q === undefined) {
      const videos = await GuideVideo.find({ published: true }).select(PUBLIC_FIELDS).sort(SORT).limit(MAX_VIDEOS).lean();
      res.json({ videos });
      return;
    }

    const { page, limit } = pageParams(q, PUBLIC_PAGE_SIZE);
    const category = textParam(q.category, 40);
    const search = textParam(q.q, 80);
    const filter: Record<string, unknown> = { published: true };
    if (category && category !== 'All') filter.category = exactly(category);
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ title: rx }, { description: rx }, { category: rx }];
    }
    const searching = Boolean(search) || (Boolean(category) && category !== 'All');

    // ?featured=0 keeps the featured video inside the normal list (it is still sorted first) instead of splitting it out.
    const splitFeatured = q.featured !== '0';
    const featured = searching || !splitFeatured ? null : await GuideVideo.findOne({ published: true }).select(PUBLIC_FIELDS).sort(SORT).lean();
    const gridFilter = featured ? { ...filter, _id: { $ne: featured._id } } : filter;
    const [videos, total, topics] = await Promise.all([
      GuideVideo.find(gridFilter).select(PUBLIC_FIELDS).sort(SORT).skip((page - 1) * limit).limit(limit).lean(),
      GuideVideo.countDocuments(gridFilter),
      GuideVideo.aggregate([{ $match: { published: true } }, { $group: { _id: '$category', count: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    ]);
    res.json({
      videos, featured, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)),
      categories: topics.filter((t: any) => t._id).map((t: any) => ({ name: t._id, count: t.count })),
    });
  } catch (err) {
    console.error('[guides/public]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** One published video by its YouTube id, so a shared ?v= link works whichever page the video is on. */
export async function publicGetGuide(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.youtubeId);
    const video = /^[A-Za-z0-9_-]{11}$/.test(id) ? await GuideVideo.findOne({ published: true, youtubeId: id }).select(PUBLIC_FIELDS).lean() : null;
    if (!video) { res.status(404).json({ message: 'Video not found' }); return; }
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.json({ video });
  } catch (err) {
    console.error('[guides/public-one]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** Without ?page: every video, as before. With ?page / ?limit (and optional ?category): one page of 10 by default. */
export async function adminListGuides(req: Request, res: Response): Promise<void> {
  try {
    if (req.query.page === undefined && req.query.limit === undefined) {
      const videos = await GuideVideo.find().sort(SORT).limit(MAX_VIDEOS).lean();
      res.json({ videos });
      return;
    }
    const { page, limit } = pageParams(req.query, ADMIN_PAGE_SIZE);
    const category = textParam(req.query.category, 40);
    const filter = category && category !== 'All' ? { category: exactly(category) } : {};
    const [videos, total] = await Promise.all([
      GuideVideo.find(filter).sort(SORT).skip((page - 1) * limit).limit(limit).lean(),
      GuideVideo.countDocuments(filter),
    ]);
    res.json({ videos, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) {
    console.error('[guides/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function adminCreateGuide(req: Request, res: Response): Promise<void> {
  try {
    const parsed = readFields(req.body, true);
    if ('error' in parsed) { res.status(400).json({ message: parsed.error, field: parsed.field }); return; }
    if (typeof parsed.data.category === 'string') await ensureCategory(parsed.data.category);
    const video = await GuideVideo.create(parsed.data);
    if (video.featured) await keepOneFeatured(video._id);
    res.status(201).json({ video });
  } catch (err) {
    console.error('[guides/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function adminUpdateGuide(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    if (!mongoose.isValidObjectId(id)) { res.status(404).json({ message: 'Video not found' }); return; }
    const parsed = readFields(req.body, false);
    if ('error' in parsed) { res.status(400).json({ message: parsed.error, field: parsed.field }); return; }
    if (typeof parsed.data.category === 'string') await ensureCategory(parsed.data.category);
    const video = await GuideVideo.findByIdAndUpdate(id, { $set: parsed.data }, { returnDocument: 'after', runValidators: true });
    if (!video) { res.status(404).json({ message: 'Video not found' }); return; }
    if (parsed.data.featured === true) await keepOneFeatured(video._id);
    res.json({ video });
  } catch (err) {
    console.error('[guides/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function adminDeleteGuide(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    const video = mongoose.isValidObjectId(id) ? await GuideVideo.findByIdAndDelete(id) : null;
    if (!video) { res.status(404).json({ message: 'Video not found' }); return; }
    res.json({ message: 'Video deleted' });
  } catch (err) {
    console.error('[guides/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ---- Categories -------------------------------------------------------------------------------

const videosUsing = (name: string) => GuideVideo.countDocuments({ category: exactly(name) });

/** Every category with how many videos use it. Categories already typed on older videos are added first. */
export async function adminListCategories(_req: Request, res: Response): Promise<void> {
  try {
    const used: string[] = (await GuideVideo.distinct('category')).filter((c: unknown) => typeof c === 'string' && c.trim());
    for (const name of used) await ensureCategory(name.trim());
    const [categories, counts] = await Promise.all([
      GuideCategory.find().sort({ nameKey: 1 }).lean(),
      GuideVideo.aggregate([{ $group: { _id: { $toLower: '$category' }, count: { $sum: 1 } } }]),
    ]);
    const byKey = new Map<string, number>(counts.map((c: any) => [c._id, c.count]));
    res.json({ categories: categories.map((c: any) => ({ _id: c._id, name: c.name, count: byKey.get(c.nameKey) || 0 })) });
  } catch (err) {
    console.error('[guides/categories]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function adminCreateCategory(req: Request, res: Response): Promise<void> {
  try {
    const parsed = readCategoryName(req.body?.name);
    if ('error' in parsed) { res.status(400).json({ message: parsed.error, field: 'name' }); return; }
    const existing = await GuideCategory.findOne({ nameKey: parsed.name.toLowerCase() }).lean();
    if (existing) { res.status(409).json({ message: `"${existing.name}" already exists`, field: 'name', category: { _id: existing._id, name: existing.name } }); return; }
    const category = await GuideCategory.create({ name: parsed.name, nameKey: parsed.name.toLowerCase() });
    res.status(201).json({ category: { _id: category._id, name: category.name, count: 0 } });
  } catch (err) {
    console.error('[guides/category-create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** Renaming a category moves its videos to the new name. */
export async function adminRenameCategory(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    const category = mongoose.isValidObjectId(id) ? await GuideCategory.findById(id) : null;
    if (!category) { res.status(404).json({ message: 'Category not found' }); return; }
    const parsed = readCategoryName(req.body?.name);
    if ('error' in parsed) { res.status(400).json({ message: parsed.error, field: 'name' }); return; }
    const key = parsed.name.toLowerCase();
    if (key !== category.nameKey && (await GuideCategory.exists({ nameKey: key }))) {
      res.status(409).json({ message: `"${parsed.name}" already exists`, field: 'name' }); return;
    }
    const old = category.name;
    category.name = parsed.name;
    category.nameKey = key;
    await category.save();
    const moved = await GuideVideo.updateMany({ category: exactly(old) }, { $set: { category: parsed.name } });
    res.json({ category: { _id: category._id, name: category.name }, videosUpdated: moved.modifiedCount ?? 0 });
  } catch (err) {
    console.error('[guides/category-rename]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** A category that videos still use is kept, so no video is left without a topic. */
export async function adminDeleteCategory(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    const category = mongoose.isValidObjectId(id) ? await GuideCategory.findById(id) : null;
    if (!category) { res.status(404).json({ message: 'Category not found' }); return; }
    const used = await videosUsing(category.name);
    if (used > 0) {
      res.status(409).json({ message: `${used} video${used === 1 ? '' : 's'} use "${category.name}". Move or delete ${used === 1 ? 'it' : 'them'} first.` }); return;
    }
    await GuideCategory.deleteOne({ _id: category._id });
    res.json({ message: 'Category deleted' });
  } catch (err) {
    console.error('[guides/category-delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
