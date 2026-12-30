import { Request, Response } from 'express';
import mongoose from 'mongoose';
import BlogCategory from '../models/BlogCategory';
import BlogPost from '../models/BlogPost';
import { PUBLIC_CACHE_CONTROL } from '../services/blogRules';

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

// GET /api/blog/categories — public: only categories with at least one published post
export async function publicListCategories(_req: Request, res: Response): Promise<void> {
  try {
    const counts = await BlogPost.aggregate([
      { $match: { status: 'published', category: { $ne: null } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);
    const ids = counts.map((c) => c._id);
    const categories = await BlogCategory.find({ _id: { $in: ids } }).sort({ name: 1 }).lean();
    const countMap: Record<string, number> = {};
    counts.forEach((c) => { countMap[String(c._id)] = c.count; });
    const withCounts = categories.map((c) => ({ ...c, postCount: countMap[String(c._id)] || 0 }));
    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    res.json({ categories: withCounts });
  } catch (err: any) {
    console.error('[blogCategory/publicList]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/blog/admin/categories — list all, with a live post count per category
export async function adminListCategories(_req: Request, res: Response): Promise<void> {
  try {
    const categories = await BlogCategory.find().sort({ name: 1 }).lean();
    const counts = await BlogPost.aggregate([
      { $match: { category: { $ne: null } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);
    const countMap: Record<string, number> = {};
    counts.forEach((c) => { countMap[String(c._id)] = c.count; });

    const withCounts = categories.map((c) => ({ ...c, postCount: countMap[String(c._id)] || 0 }));
    res.json({ categories: withCounts });
  } catch (err: any) {
    console.error('[blogCategory/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/blog/admin/categories  { name }
export async function adminCreateCategory(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { name } = req.body;
    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }

    const slug = slugify(name);
    if (!slug) { res.status(400).json({ message: 'Invalid category name' }); return; }

    const exists = await BlogCategory.findOne({ $or: [{ name: name.trim() }, { slug }] });
    if (exists) { res.status(409).json({ message: 'A category with that name already exists' }); return; }

    const category = await BlogCategory.create({ name: name.trim(), slug, createdBy: superAdminId });
    res.status(201).json({ message: 'Category created', category });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A category with that name already exists' }); return; }
    console.error('[blogCategory/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/blog/admin/categories/:id  { name }
export async function adminUpdateCategory(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { name } = req.body;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }
    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }

    const slug = slugify(name);
    const dup = await BlogCategory.findOne({ _id: { $ne: id }, $or: [{ name: name.trim() }, { slug }] });
    if (dup) { res.status(409).json({ message: 'A category with that name already exists' }); return; }

    const category = await BlogCategory.findByIdAndUpdate(id, { name: name.trim(), slug }, { returnDocument: 'after' });
    if (!category) { res.status(404).json({ message: 'Category not found' }); return; }
    res.json({ message: 'Category updated', category });
  } catch (err: any) {
    console.error('[blogCategory/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/blog/admin/categories/:id
export async function adminDeleteCategory(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const inUse = await BlogPost.countDocuments({ category: id });
    if (inUse > 0) {
      res.status(409).json({ message: `${inUse} post(s) still use this category. Reassign them first.` });
      return;
    }

    const category = await BlogCategory.findByIdAndDelete(id);
    if (!category) { res.status(404).json({ message: 'Category not found' }); return; }
    res.json({ message: 'Category deleted' });
  } catch (err: any) {
    console.error('[blogCategory/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}