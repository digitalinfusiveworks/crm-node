import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  generateBankExport, listBankPayments, downloadBankPaymentCsv, reconcileBankPaymentLine,
  generateAccountingExport, listAccountingEntries, downloadAccountingCsv,
} from '../controllers/payrollExports';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Payroll Exports
 *   description: Bank payment file and accounting/GL export (spec §25, Phase 6), run as async jobs. See PAYROLL_MODULE.md.
 */

router.post('/bank', requireAuth, generateBankExport);
router.get('/bank', requireAuth, listBankPayments);
router.get('/bank/:id/download', requireAuth, downloadBankPaymentCsv);
router.patch('/bank/:id/lines/:employeeId', requireAuth, reconcileBankPaymentLine);

router.post('/accounting', requireAuth, generateAccountingExport);
router.get('/accounting', requireAuth, listAccountingEntries);
router.get('/accounting/:id/download', requireAuth, downloadAccountingCsv);

export default router;
