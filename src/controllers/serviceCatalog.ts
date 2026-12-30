import { Request, Response } from 'express';
import mongoose from 'mongoose';
import ServiceCategory, { SERVICE_CATEGORY_STATUSES } from '../models/ServiceCategory';
import CatalogService, { CATALOG_SERVICE_STATUSES, DISCOUNT_TYPES } from '../models/CatalogService';

// ─── Helpers ────────────────────────────────────────────────────────────────

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  const accountType = (req as any).accountType;
  return {
    id: (req as any).userId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
  };
}

function workspaceOf(req: Request) {
  return (req as any).workspaceId ?? (req as any).userId;
}

function isValidId(id: any): boolean {
  return typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);
}

// ─── Categories ─────────────────────────────────────────────────────────────

export async function createCategory(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { name, description, displayOrder } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Category name is required' });
    }

    const actor = currentActor(req);
    const category = await ServiceCategory.create({
      workspaceId,
      name: String(name).trim(),
      description: description?.trim(),
      displayOrder: Number.isFinite(displayOrder) ? displayOrder : 0,
      createdBy: actor.id,
      createdByModel: actor.model,
    });

    return res.status(201).json(category);
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.status(409).json({ message: 'A category with this name already exists' });
    }
    return res.status(500).json({ message: err.message });
  }
}

export async function listCategories(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { status, search } = req.query as { status?: string; search?: string };

    const filter: Record<string, any> = { workspaceId };
    if (status && SERVICE_CATEGORY_STATUSES.includes(status as any)) filter.status = status;
    if (search) filter.name = { $regex: String(search).trim(), $options: 'i' };

    const categories = await ServiceCategory.find(filter)
      .sort({ displayOrder: 1, name: 1 })
      .lean();

    // Attach a live count of catalog services per category — helps the UI
    // decide whether a category can be safely deleted.
    const counts = await CatalogService.aggregate([
      { $match: { workspaceId: new mongoose.Types.ObjectId(workspaceId), status: { $ne: 'Archived' } } },
      { $group: { _id: '$categoryId', count: { $sum: 1 } } },
    ]);
    const countByCategory = new Map(counts.map((c: any) => [String(c._id), c.count]));

    return res.json(
      categories.map((c) => ({ ...c, serviceCount: countByCategory.get(String(c._id)) ?? 0 }))
    );
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function updateCategory(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Category not found' });

    const category = await ServiceCategory.findOne({ _id: id, workspaceId });
    if (!category) return res.status(404).json({ message: 'Category not found' });

    const { name, description, status, displayOrder } = req.body;
    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ message: 'Category name cannot be empty' });
      category.name = String(name).trim();
    }
    if (description !== undefined) category.description = description?.trim();
    if (status !== undefined) {
      if (!SERVICE_CATEGORY_STATUSES.includes(status)) {
        return res.status(400).json({ message: 'Invalid status' });
      }
      category.status = status;
    }
    if (displayOrder !== undefined) category.displayOrder = Number(displayOrder) || 0;

    await category.save();
    return res.json(category);
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.status(409).json({ message: 'A category with this name already exists' });
    }
    return res.status(500).json({ message: err.message });
  }
}

export async function deleteCategory(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Category not found' });

    const category = await ServiceCategory.findOne({ _id: id, workspaceId });
    if (!category) return res.status(404).json({ message: 'Category not found' });

    const inUse = await CatalogService.countDocuments({ workspaceId, categoryId: id });
    if (inUse > 0) {
      return res.status(409).json({
        message: `Cannot delete — ${inUse} service(s) use this category. Set it to Inactive instead.`,
      });
    }

    await category.deleteOne();
    return res.json({ message: 'Category deleted' });
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

// ─── Services ───────────────────────────────────────────────────────────────

function validateServicePayload(body: any, { partial }: { partial: boolean }) {
  const errors: string[] = [];

  if (!partial || body.name !== undefined) {
    if (!body.name || !String(body.name).trim()) errors.push('Service name is required');
  }
  if (!partial || body.categoryId !== undefined) {
    if (!isValidId(body.categoryId)) errors.push('A valid category is required');
  }
  if (!partial || body.unit !== undefined) {
    if (!body.unit || !String(body.unit).trim()) errors.push('Unit is required');
  }
  if (!partial || body.basePrice !== undefined) {
    if (body.basePrice === undefined || body.basePrice === null || Number(body.basePrice) < 0 || Number.isNaN(Number(body.basePrice))) {
      errors.push('Base price is required and cannot be negative');
    }
  }
  if (body.costPrice !== undefined && body.costPrice !== null && Number(body.costPrice) < 0) {
    errors.push('Cost price cannot be negative');
  }
  if (body.taxRatePercent !== undefined && (Number(body.taxRatePercent) < 0 || Number(body.taxRatePercent) > 100)) {
    errors.push('Tax rate must be between 0 and 100');
  }
  if (body.discountType !== undefined && !DISCOUNT_TYPES.includes(body.discountType)) {
    errors.push('Invalid discount type');
  }
  if (body.discountValue !== undefined && Number(body.discountValue) < 0) {
    errors.push('Discount value cannot be negative');
  }

  return errors;
}

export async function createService(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const errors = validateServicePayload(req.body, { partial: false });
    if (errors.length) return res.status(400).json({ message: errors[0], errors });

    const category = await ServiceCategory.findOne({ _id: req.body.categoryId, workspaceId });
    if (!category) return res.status(400).json({ message: 'Category not found in your workspace' });

    const actor = currentActor(req);
    const {
      name, sku, categoryId, description, unit,
      costPrice, basePrice, taxRatePercent,
      discountType, discountValue, duration, internalNotes,
    } = req.body;

    const service = await CatalogService.create({
      workspaceId,
      name: String(name).trim(),
      sku: sku ? String(sku).trim().toUpperCase() : undefined,
      categoryId,
      description: description?.trim(),
      unit: String(unit).trim(),
      costPrice: costPrice != null ? Number(costPrice) : undefined,
      basePrice: Number(basePrice),
      taxRatePercent: taxRatePercent != null ? Number(taxRatePercent) : 0,
      discountType: discountType ?? 'percentage',
      discountValue: discountValue != null ? Number(discountValue) : 0,
      duration: duration?.trim(),
      internalNotes: internalNotes?.trim(),
      status: 'Active',
      priceHistory: [{
        basePrice: Number(basePrice),
        costPrice: costPrice != null ? Number(costPrice) : undefined,
        changedAt: new Date(),
        changedBy: actor.id,
        changedByModel: actor.model,
      }],
      createdBy: actor.id,
      createdByModel: actor.model,
    });

    return res.status(201).json(service);
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.status(409).json({ message: 'A service with this SKU already exists' });
    }
    return res.status(500).json({ message: err.message });
  }
}

export async function listServices(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const {
      search, categoryId, status, minPrice, maxPrice,
      sortBy = 'name', sortDir = 'asc',
      page = '1', limit = '25',
      activeOnly,
    } = req.query as Record<string, string>;

    const filter: Record<string, any> = { workspaceId };

    if (search) {
      filter.$or = [
        { name: { $regex: search.trim(), $options: 'i' } },
        { sku: { $regex: search.trim(), $options: 'i' } },
      ];
    }
    if (categoryId && isValidId(categoryId)) filter.categoryId = categoryId;

    if (status && CATALOG_SERVICE_STATUSES.includes(status as any)) {
      filter.status = status;
    } else if (activeOnly === 'true') {
      // Default picklist behaviour for quotation/invoice line-item selection —
      // only Active services are selectable (spec §2 "Service Status").
      filter.status = 'Active';
    } else {
      // Default admin list view: everything except Archived.
      filter.status = { $ne: 'Archived' };
    }

    if (minPrice || maxPrice) {
      filter.basePrice = {};
      if (minPrice) filter.basePrice.$gte = Number(minPrice);
      if (maxPrice) filter.basePrice.$lte = Number(maxPrice);
    }

    const sortField = ['name', 'basePrice', 'createdAt'].includes(sortBy) ? sortBy : 'name';
    const sort: Record<string, 1 | -1> = { [sortField]: sortDir === 'desc' ? -1 : 1 };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));

    const [services, total] = await Promise.all([
      CatalogService.find(filter)
        .populate('categoryId', 'name status')
        .sort(sort)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      CatalogService.countDocuments(filter),
    ]);

    return res.json({
      services,
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
    });
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function getService(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Service not found' });

    const service = await CatalogService.findOne({ _id: id, workspaceId })
      .populate('categoryId', 'name status');
    if (!service) return res.status(404).json({ message: 'Service not found' });

    return res.json(service);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function updateService(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Service not found' });

    const service = await CatalogService.findOne({ _id: id, workspaceId });
    if (!service) return res.status(404).json({ message: 'Service not found' });

    const errors = validateServicePayload(req.body, { partial: true });
    if (errors.length) return res.status(400).json({ message: errors[0], errors });

    if (req.body.categoryId !== undefined) {
      const category = await ServiceCategory.findOne({ _id: req.body.categoryId, workspaceId });
      if (!category) return res.status(400).json({ message: 'Category not found in your workspace' });
      service.categoryId = req.body.categoryId;
    }

    const {
      name, sku, description, unit, costPrice, basePrice,
      taxRatePercent, discountType, discountValue, duration, internalNotes, status,
    } = req.body;

    if (name !== undefined) service.name = String(name).trim();
    if (sku !== undefined) service.sku = sku ? String(sku).trim().toUpperCase() : undefined;
    if (description !== undefined) service.description = description?.trim();
    if (unit !== undefined) service.unit = String(unit).trim();
    if (taxRatePercent !== undefined) service.taxRatePercent = Number(taxRatePercent);
    if (discountType !== undefined) service.discountType = discountType;
    if (discountValue !== undefined) service.discountValue = Number(discountValue);
    if (duration !== undefined) service.duration = duration?.trim();
    if (internalNotes !== undefined) service.internalNotes = internalNotes?.trim();
    if (status !== undefined) {
      if (!CATALOG_SERVICE_STATUSES.includes(status)) return res.status(400).json({ message: 'Invalid status' });
      service.status = status;
    }

    // Pricing history: only append when price actually changes (spec §2
    // "Pricing history if supported by architecture").
    const priceChanged =
      (basePrice !== undefined && Number(basePrice) !== service.basePrice) ||
      (costPrice !== undefined && Number(costPrice) !== service.costPrice);

    if (basePrice !== undefined) service.basePrice = Number(basePrice);
    if (costPrice !== undefined) service.costPrice = costPrice != null ? Number(costPrice) : undefined;

    if (priceChanged) {
      const actor = currentActor(req);
      service.priceHistory.push({
        basePrice: service.basePrice,
        costPrice: service.costPrice,
        changedAt: new Date(),
        changedBy: actor.id,
        changedByModel: actor.model,
      });
    }

    await service.save();
    return res.json(service);
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.status(409).json({ message: 'A service with this SKU already exists' });
    }
    return res.status(500).json({ message: err.message });
  }
}

export async function duplicateService(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Service not found' });

    const original = await CatalogService.findOne({ _id: id, workspaceId }).lean();
    if (!original) return res.status(404).json({ message: 'Service not found' });

    const actor = currentActor(req);
    const { _id, createdAt, updatedAt, sku, priceHistory, ...rest } = original as any;

    const copy = await CatalogService.create({
      ...rest,
      name: `${original.name} (Copy)`,
      sku: undefined, // SKU must stay unique — copies start without one
      status: 'Inactive', // reviewed before going live, mirrors "duplicate" UX conventions
      priceHistory: [{
        basePrice: original.basePrice,
        costPrice: original.costPrice,
        changedAt: new Date(),
        changedBy: actor.id,
        changedByModel: actor.model,
      }],
      createdBy: actor.id,
      createdByModel: actor.model,
    });

    return res.status(201).json(copy);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

/**
 * Soft delete only — a service referenced by a quotation or invoice must
 * keep resolving for those historical documents (spec §18). This sets
 * status to 'Archived' rather than removing the document.
 */
export async function deleteService(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Service not found' });

    const service = await CatalogService.findOneAndUpdate(
      { _id: id, workspaceId },
      { status: 'Archived' },
      { returnDocument: 'after' }
    );
    if (!service) return res.status(404).json({ message: 'Service not found' });

    return res.json({ message: 'Service archived', service });
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function bulkUpdateStatus(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { ids, status } = req.body as { ids: string[]; status: string };

    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({ message: 'ids must be a non-empty array' });
    }
    if (!CATALOG_SERVICE_STATUSES.includes(status as any)) {
      return res.status(400).json({ message: 'Invalid status' });
    }
    const validIds = ids.filter(isValidId);

    const result = await CatalogService.updateMany(
      { _id: { $in: validIds }, workspaceId },
      { status }
    );

    return res.json({ message: `${result.modifiedCount} service(s) updated`, modifiedCount: result.modifiedCount });
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}