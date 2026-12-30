import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { listJobs, getJob } from '../controllers/jobs';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Jobs
 *   description: Async job status polling (Queued/Processing/Completed/Failed — spec §23). See PAYROLL_MODULE.md.
 */

router.get('/', requireAuth, listJobs);
router.get('/:id', requireAuth, getJob);

export default router;
