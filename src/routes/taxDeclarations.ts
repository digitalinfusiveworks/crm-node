import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  listTaxDeclarations, getMyTaxDeclaration, upsertMyTaxDeclaration, upsertEmployeeTaxDeclaration,
} from '../controllers/taxDeclarations';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Tax Declarations
 *   description: Employee tax regime selection and investment declarations (Phase 6). See PAYROLL_MODULE.md.
 */

router.get('/', requireAuth, listTaxDeclarations);
router.get('/my', requireAuth, getMyTaxDeclaration);
router.post('/my', requireAuth, upsertMyTaxDeclaration);
router.post('/:employeeId', requireAuth, upsertEmployeeTaxDeclaration);

export default router;
