import { Request, Response } from 'express';
import mongoose from 'mongoose';
import GlossaryCategory from '../models/GlossaryCategory';
import GlossaryTerm from '../models/GlossaryTerm';

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}


// GET /api/glossary/categories — public: only categories with at least one published term
export async function publicListCategories(_req: Request, res: Response): Promise<void> {
  try {
    const counts = await GlossaryTerm.aggregate([
      { $match: { status: 'published', category: { $ne: null } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);
    const ids = counts.map((c) => c._id);
    const categories = await GlossaryCategory.find({ _id: { $in: ids } }).sort({ name: 1 }).lean();
    const countMap: Record<string, number> = {};
    counts.forEach((c) => { countMap[String(c._id)] = c.count; });
    const withCounts = categories.map((c) => ({ ...c, termCount: countMap[String(c._id)] || 0 }));
    res.json({ categories: withCounts });
  } catch (err: any) {
    console.error('[glossaryCategory/publicList]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/glossary/admin/categories — list all, with a live term count per category
export async function adminListCategories(_req: Request, res: Response): Promise<void> {
  try {
    const categories = await GlossaryCategory.find().sort({ name: 1 }).lean();
    const counts = await GlossaryTerm.aggregate([
      { $match: { category: { $ne: null } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);
    const countMap: Record<string, number> = {};
    counts.forEach((c) => { countMap[String(c._id)] = c.count; });

    const withCounts = categories.map((c) => ({ ...c, termCount: countMap[String(c._id)] || 0 }));
    res.json({ categories: withCounts });
  } catch (err: any) {
    console.error('[glossaryCategory/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/glossary/admin/categories  { name }
export async function adminCreateCategory(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { name } = req.body;
    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }

    const slug = slugify(name);
    if (!slug) { res.status(400).json({ message: 'Invalid category name' }); return; }

    const exists = await GlossaryCategory.findOne({ $or: [{ name: name.trim() }, { slug }] });
    if (exists) { res.status(409).json({ message: 'A category with that name already exists' }); return; }

    const category = await GlossaryCategory.create({ name: name.trim(), slug, createdBy: superAdminId });
    res.status(201).json({ message: 'Category created', category });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A category with that name already exists' }); return; }
    console.error('[glossaryCategory/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/glossary/admin/categories/:id  { name }
export async function adminUpdateCategory(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { name } = req.body;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }
    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }

    const slug = slugify(name);
    const dup = await GlossaryCategory.findOne({ _id: { $ne: id }, $or: [{ name: name.trim() }, { slug }] });
    if (dup) { res.status(409).json({ message: 'A category with that name already exists' }); return; }

    const category = await GlossaryCategory.findByIdAndUpdate(id, { name: name.trim(), slug }, { returnDocument: 'after' });
    if (!category) { res.status(404).json({ message: 'Category not found' }); return; }
    res.json({ message: 'Category updated', category });
  } catch (err: any) {
    console.error('[glossaryCategory/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/glossary/admin/categories/:id
export async function adminDeleteCategory(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const inUse = await GlossaryTerm.countDocuments({ category: id });
    if (inUse > 0) {
      res.status(409).json({ message: `${inUse} term(s) still use this category. Reassign them first.` });
      return;
    }

    const category = await GlossaryCategory.findByIdAndDelete(id);
    if (!category) { res.status(404).json({ message: 'Category not found' }); return; }
    res.json({ message: 'Category deleted' });
  } catch (err: any) {
    console.error('[glossaryCategory/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}