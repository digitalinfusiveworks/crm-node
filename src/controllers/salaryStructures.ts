import { Request, Response } from 'express';
import SalaryStructure from '../models/SalaryStructure';
import SalaryComponent from '../models/SalaryComponent';
import EmployeeSalary from '../models/EmployeeSalary';
import { currentActor, isOwnerOrAdmin, resolveActorName, writePayrollAudit } from '../services/payrollHelpers';

// ─── List / detail ──────────────────────────────────────────────────────
export async function listSalaryStructures(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { includeInactive } = req.query;
    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (!includeInactive) filter.isActive = true;
    const structures = await SalaryStructure.find(filter).sort({ name: 1 }).lean();
    // Trim to a summary list — full version history is fetched via getSalaryStructure.
    res.json({
      structures: structures.map((s) => ({
        _id: s._id, name: s.name, description: s.description, currency: s.currency,
        payFrequency: s.payFrequency, isActive: s.isActive,
        versionCount: s.versions?.length || 0,
        activeVersion: pickActiveVersion(s.versions || []),
      })),
    });
  } catch (err: any) {
    console.error('[salaryStructures/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getSalaryStructure(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const structure = await SalaryStructure.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).lean();
    if (!structure) { res.status(404).json({ message: 'Salary structure not found' }); return; }
    res.json({ structure, activeVersion: pickActiveVersion(structure.versions || []) });
  } catch (err: any) {
    console.error('[salaryStructures/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

function pickActiveVersion(versions: any[], on: Date = new Date()) {
  const candidates = versions.filter((v) => v.effectiveFrom <= on && (!v.effectiveTo || v.effectiveTo >= on));
  if (!candidates.length) return null;
  return candidates.sort((a, b) => new Date(b.effectiveFrom).getTime() - new Date(a.effectiveFrom).getTime())[0];
}

// ─── Create (structure + its first version) ─────────────────────────────
export async function createSalaryStructure(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { name, description, currency, payFrequency, componentIds, effectiveFrom, eligibilityNote } = req.body;

    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }
    if (!Array.isArray(componentIds) || !componentIds.length) {
      res.status(400).json({ message: 'componentIds must be a non-empty array of SalaryComponent ids' });
      return;
    }

    const components = await SalaryComponent.find({ _id: { $in: componentIds }, workspaceId, isDeleted: false, isActive: true }).lean();
    if (components.length !== componentIds.length) {
      res.status(400).json({ message: 'One or more components were not found or are inactive' });
      return;
    }
    if (!components.some((c) => c.category === 'earning')) {
      res.status(400).json({ message: 'A salary structure must include at least one earning component' });
      return;
    }

    const actor = currentActor(req);
    const structure = await SalaryStructure.create({
      workspaceId, name: String(name).trim(), description, currency: currency || 'INR',
      payFrequency: payFrequency || 'monthly',
      createdBy: actor.id, createdByModel: actor.model,
      versions: [{
        version: 1,
        effectiveFrom: effectiveFrom ? new Date(effectiveFrom) : new Date(),
        effectiveTo: null,
        components: components.map((c) => ({ componentId: c._id, code: c.code, name: c.name, category: c.category })),
        eligibilityNote,
        createdBy: actor.id, createdByModel: actor.model, createdAt: new Date(),
      }],
    });

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({
      workspaceId, entityType: 'SalaryStructure', entityId: structure._id, action: 'CREATE',
      after: structure.toObject(), actorId: actor.id, actorModel: actor.model, actorName,
    });

    res.status(201).json({ message: 'Salary structure created', structure });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A salary structure with this name already exists' }); return; }
    console.error('[salaryStructures/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── New version (spec §3.5 "clearly show active and historical versions") ─
// Adding a new version never rewrites an old one — it closes the currently
// open version's effectiveTo (day before the new version's effectiveFrom)
// and appends a new one. Employees already assigned against an older
// version keep referencing it (EmployeeSalary snapshots its own component
// amounts) until THEY get a revision onto the new version.
export async function createSalaryStructureVersion(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { componentIds, effectiveFrom, eligibilityNote } = req.body;

    const structure = await SalaryStructure.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!structure) { res.status(404).json({ message: 'Salary structure not found' }); return; }
    if (!Array.isArray(componentIds) || !componentIds.length) {
      res.status(400).json({ message: 'componentIds must be a non-empty array' });
      return;
    }
    const newEffectiveFrom = effectiveFrom ? new Date(effectiveFrom) : new Date();

    const components = await SalaryComponent.find({ _id: { $in: componentIds }, workspaceId, isDeleted: false, isActive: true }).lean();
    if (components.length !== componentIds.length) {
      res.status(400).json({ message: 'One or more components were not found or are inactive' });
      return;
    }

    const before = structure.toObject();

    // Close out any version whose window now overlaps the new one.
    for (const v of structure.versions) {
      if (!v.effectiveTo && v.effectiveFrom < newEffectiveFrom) {
        v.effectiveTo = new Date(newEffectiveFrom.getTime() - 24 * 60 * 60 * 1000);
      }
    }

    const actor = currentActor(req);
    const nextVersionNumber = Math.max(0, ...structure.versions.map((v) => v.version)) + 1;
    structure.versions.push({
      version: nextVersionNumber,
      effectiveFrom: newEffectiveFrom,
      effectiveTo: null,
      components: components.map((c) => ({ componentId: c._id, code: c.code, name: c.name, category: c.category })),
      eligibilityNote,
      createdBy: actor.id, createdByModel: actor.model, createdAt: new Date(),
    } as any);
    await structure.save();

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({
      workspaceId, entityType: 'SalaryStructure', entityId: structure._id, action: 'NEW_VERSION',
      before, after: structure.toObject(), actorId: actor.id, actorModel: actor.model, actorName,
    });

    res.status(201).json({ message: 'New structure version created', structure });
  } catch (err: any) {
    console.error('[salaryStructures/createVersion]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updateSalaryStructureMeta(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { name, description, isActive } = req.body;
    const structure = await SalaryStructure.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!structure) { res.status(404).json({ message: 'Salary structure not found' }); return; }

    if (name !== undefined) structure.name = String(name).trim();
    if (description !== undefined) structure.description = description;
    if (isActive !== undefined) structure.isActive = !!isActive;
    await structure.save();

    res.json({ message: 'Salary structure updated', structure });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A salary structure with this name already exists' }); return; }
    console.error('[salaryStructures/updateMeta]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function deleteSalaryStructure(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const inUse = await EmployeeSalary.exists({ workspaceId, salaryStructureId: req.params.id, status: 'active' });
    if (inUse) {
      res.status(409).json({ message: 'This structure is assigned to active employees and cannot be deleted. Deactivate it instead.' });
      return;
    }
    const structure = await SalaryStructure.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: false },
      { $set: { isDeleted: true, isActive: false } },
      { returnDocument: 'after' }
    );
    if (!structure) { res.status(404).json({ message: 'Salary structure not found' }); return; }
    res.json({ message: 'Salary structure deleted' });
  } catch (err: any) {
    console.error('[salaryStructures/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
