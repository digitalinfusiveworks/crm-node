import { Request, Response } from 'express';
import ExpenseCategory from '../models/ExpenseCategory';
import Expense from '../models/Expense';

// ─── CREATE ───────────────────────────────────────────────────────────────
// A category with no parentId is top-level; parentId set makes it a
// subcategory. Only one level of nesting is enforced here — a subcategory
// cannot itself be a parent — matching the handover doc's two-level examples.
export async function createExpenseCategory(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, parentId, description } = req.body;

    if (!name || !String(name).trim()) {
      res.status(400).json({ message: 'name is required' });
      return;
    }

    let resolvedParentId: any = null;
    if (parentId) {
      const parent = await ExpenseCategory.findOne({ _id: parentId, workspaceId, isDeleted: false });
      if (!parent) { res.status(400).json({ message: 'Parent category not found' }); return; }
      if (parent.parentId) {
        res.status(400).json({ message: 'Only one level of subcategories is supported — the chosen parent is itself a subcategory' });
        return;
      }
      resolvedParentId = parent._id;
    }

    const category = await ExpenseCategory.create({
      workspaceId,
      name: String(name).trim(),
      parentId: resolvedParentId,
      description,
    });

    res.status(201).json({ message: 'Category created', category });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ message: 'A category with this name already exists at this level' });
      return;
    }
    console.error('[expenseCategories/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── LIST (flat, with subcategories nested for convenience) ───────────────
export async function listExpenseCategories(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { includeInactive } = req.query;

    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (!includeInactive) filter.isActive = true;

    const all = await ExpenseCategory.find(filter).sort({ name: 1 }).lean();
    const topLevel = all.filter((c) => !c.parentId);
    const tree = topLevel.map((c) => ({
      ...c,
      subCategories: all.filter((s) => String(s.parentId) === String(c._id)),
    }));

    res.json({ total: all.length, categories: tree, flat: all });
  } catch (err) {
    console.error('[expenseCategories/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── UPDATE ───────────────────────────────────────────────────────────────
export async function updateExpenseCategory(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const category = await ExpenseCategory.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!category) { res.status(404).json({ message: 'Category not found' }); return; }

    const { name, description, isActive } = req.body;
    if (name != null && String(name).trim()) category.name = String(name).trim();
    if (description != null) category.description = description;
    if (isActive != null) category.isActive = !!isActive;

    await category.save();
    res.json({ message: 'Category updated', category });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ message: 'A category with this name already exists at this level' });
      return;
    }
    console.error('[expenseCategories/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── DELETE (soft; blocked if in use or has subcategories) ────────────────
export async function deleteExpenseCategory(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const category = await ExpenseCategory.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!category) { res.status(404).json({ message: 'Category not found' }); return; }

    const hasChildren = await ExpenseCategory.exists({ workspaceId, parentId: category._id, isDeleted: false });
    if (hasChildren) {
      res.status(409).json({ message: 'Delete or reassign its subcategories first' });
      return;
    }

    const inUse = await Expense.exists({
      workspaceId,
      isDeleted: false,
      $or: [{ categoryId: category._id }, { subCategoryId: category._id }],
    });
    if (inUse) {
      res.status(409).json({ message: 'This category is used by existing expenses — deactivate it instead of deleting' });
      return;
    }

    category.isDeleted = true;
    category.deletedAt = new Date();
    await category.save();
    res.json({ message: 'Category deleted' });
  } catch (err) {
    console.error('[expenseCategories/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
