import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { listLoans, createLoan, updateLoanStatus, getLoanRepayments } from '../controllers/loans';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Loans & Advances
 *   description: Employee loans/advances recovered via payroll EMI deduction. See PAYROLL_MODULE.md.
 */

/**
 * @swagger
 * /api/loans:
 *   get:
 *     summary: List loans/advances (own, for a member; all, for owner/Admin)
 *     tags: [Loans & Advances]
 *     security: [{ BearerAuth: [] }]
 *   post:
 *     summary: Record a new loan/advance (owner/Admin only)
 *     tags: [Loans & Advances]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/', requireAuth, listLoans);
router.post('/', requireAuth, createLoan);

router.patch('/:id/status', requireAuth, updateLoanStatus);
router.get('/:id/repayments', requireAuth, getLoanRepayments);

export default router;
