import { Request, Response } from 'express';
import Module from '../models/Module';
import { offFor } from '../services/workspaceSwitch';
import { isPermissionOff } from '../config/globalModules';

// GET /api/modules
export async function listModules(req: Request, res: Response): Promise<void> {
  try {
    const [all, off] = await Promise.all([Module.find({ isActive: true }).sort({ createdAt: 1 }), offFor((req as any).workspaceId)]);
    // A module or part the SuperAdmin switched off is hidden from every permission screen (Team, Roles, Invite).
    const modules = off.length ? all.filter((m) => !isPermissionOff(String(m.key), off)) : all;
    res.json({ modules });
  } catch (err) {
    console.error('[modules/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/modules
export async function createModule(req: Request, res: Response): Promise<void> {
  try {
    const { key, label, description } = req.body;

    if (!key || !label) {
      res.status(400).json({ message: 'key and label are required' });
      return;
    }

    const module = await Module.create({ key, label, description });
    res.status(201).json({ message: 'Module created', module });
  } catch (err: any) {
    if (err.code === 11000) {
      res.status(409).json({ message: `Module key "${req.body.key}" already exists` });
      return;
    }
    console.error('[modules/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/modules/:id
export async function updateModule(req: Request, res: Response): Promise<void> {
  try {
    const { label, description, isActive } = req.body;

    const module = await Module.findByIdAndUpdate(
      req.params.id,
      {
        ...(label       !== undefined && { label }),
        ...(description !== undefined && { description }),
        ...(isActive    !== undefined && { isActive }),
      },
      { returnDocument: 'after' },
    );

    if (!module) {
      res.status(404).json({ message: 'Module not found' });
      return;
    }

    res.json({ message: 'Module updated', module });
  } catch (err) {
    console.error('[modules/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/modules/:id
export async function deleteModule(req: Request, res: Response): Promise<void> {
  try {
    const module = await Module.findByIdAndUpdate(
      req.params.id,
      { $set: { isActive: false } },
      { returnDocument: 'after' }
    );

    if (!module) {
      res.status(404).json({ message: 'Module not found' });
      return;
    }

    res.json({ message: 'Module deleted' });
  } catch (err) {
    console.error('[modules/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
