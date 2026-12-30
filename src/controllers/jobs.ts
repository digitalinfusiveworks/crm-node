import { Request, Response } from 'express';
import JobRun from '../models/JobRun';
import { isOwnerOrAdmin } from '../services/payrollHelpers';

export async function listJobs(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { type } = req.query;
    const filter: Record<string, any> = { workspaceId };
    if (type) filter.type = type;
    const jobs = await JobRun.find(filter).sort({ createdAt: -1 }).limit(50).lean();
    res.json({ jobs });
  } catch (err: any) {
    console.error('[jobs/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getJob(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const job = await JobRun.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!job) { res.status(404).json({ message: 'Job not found' }); return; }
    res.json({ job });
  } catch (err: any) {
    console.error('[jobs/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
