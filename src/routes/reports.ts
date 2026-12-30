import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { listReportTypes, getReport, getPayrollAnalyticsHandler } from '../controllers/reports';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Reports
 *   description: The Payroll Reports Hub (spec §10) and payroll analytics (Phase 7). See PAYROLL_MODULE.md.
 */

router.get('/payroll', requireAuth, listReportTypes);
router.get('/payroll/analytics', requireAuth, getPayrollAnalyticsHandler);
router.get('/payroll/:reportType', requireAuth, getReport);

export default router;
