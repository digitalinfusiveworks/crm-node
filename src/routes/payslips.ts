import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  listPayslips, getPayslip, listMyPayslips, downloadPayslip,
  regeneratePayslip, publishPayslip, unpublishPayslip, bulkGeneratePayslips,
} from '../controllers/payslips';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Payslips
 *   description: Generated payslips — admin management + the employee self-service portal. See PAYROLL_MODULE.md.
 */

/**
 * @swagger
 * /api/payslips:
 *   get:
 *     summary: List payslips (owner/Admin only)
 *     tags: [Payslips]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/', requireAuth, listPayslips);

/**
 * @swagger
 * /api/payslips/my:
 *   get:
 *     summary: List the current employee's own published payslips
 *     tags: [Payslips]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/my', requireAuth, listMyPayslips);

router.post('/bulk-generate', requireAuth, bulkGeneratePayslips);

/**
 * @swagger
 * /api/payslips/{id}:
 *   get:
 *     summary: Get a payslip (own, if published; any, for owner/Admin)
 *     tags: [Payslips]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id', requireAuth, getPayslip);
router.get('/:id/download', requireAuth, downloadPayslip);
router.post('/:id/regenerate', requireAuth, regeneratePayslip);
router.post('/:id/publish', requireAuth, publishPayslip);
router.post('/:id/unpublish', requireAuth, unpublishPayslip);

export default router;
