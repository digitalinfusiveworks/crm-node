import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { generateForm16, listForm16, downloadForm16 } from '../controllers/form16';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Form 16
 *   description: Annual salary & tax certificate (Phase 6). See PAYROLL_MODULE.md.
 */

router.get('/', requireAuth, listForm16);
router.post('/:employeeId/generate', requireAuth, generateForm16);
router.get('/:id/download', requireAuth, downloadForm16);

export default router;
