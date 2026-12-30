import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { listPayrollAuditLogs } from '../controllers/payrollAudit';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Payroll Audit
 *   description: Read-only search over the Payroll audit trail (spec §13.9/§22). See PAYROLL_MODULE.md.
 */

router.get('/', requireAuth, listPayrollAuditLogs);

export default router;
