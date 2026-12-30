import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import * as handlers from '../controllers/salesTargets';

const router = Router();
// Local rate limit applies only to sales-target routes.
const windows = new Map<string, { count: number; until: number }>();

router.use(requireAuth, requirePermission('salesTargets', 'read'));

router.use((req: Request, res: Response, next: NextFunction) => {
  if (req.body !== undefined && (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body))) { res.status(400).json({ message: 'Provide a JSON object' }); return; }
  req.body = req.body || {};
  const now = Date.now(), key = String((req as any).userId);
  if (windows.size > 10000) for (const [k, v] of windows) if (v.until <= now) windows.delete(k);
  const row = windows.get(key);
  if (!row || row.until <= now) { windows.set(key, { count: 1, until: now + 60000 }); next(); return; }
  if (++row.count > 120) { res.setHeader('Retry-After', Math.ceil((row.until - now) / 1000)); res.status(429).json({ message: 'Too many sales requests. Try again shortly.' }); return; }
  next();
});

router.get('/options', handlers.getOptions);

router.get('/targets', handlers.getTargets);

router.get('/reports', handlers.getReports);

router.get('/targets/:id/history', handlers.getTargetsIdHistory);

router.get('/targets/:id', handlers.getTargetsId);

router.post('/targets', requirePermission('salesTargets', 'write'), handlers.postTargets);

router.put('/targets/:id', requirePermission('salesTargets', 'update'), handlers.putTargetsId);

router.post('/targets/:id/duplicate', requirePermission('salesTargets', 'write'), handlers.postTargetsIdDuplicate);

router.put('/targets/:id/allocations', requirePermission('salesTargets', 'update'), handlers.putTargetsIdAllocations);

router.delete('/targets/:id', requirePermission('salesTargets', 'delete'), handlers.deleteTargetsId);

export default router;
