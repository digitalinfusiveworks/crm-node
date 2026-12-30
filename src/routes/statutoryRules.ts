import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  listStatutoryRules, createStatutoryRule, updateStatutoryRule, deleteStatutoryRule,
  seedStatutoryRules, reconcileStatutoryComponents, listTaxSlabs, createTaxSlab, updateTaxSlab, deleteTaxSlab,
} from '../controllers/statutoryRules';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Statutory Rules
 *   description: Versioned PF/ESI/PT/LWF/TDS rate configuration (Phase 6). See PAYROLL_MODULE.md.
 */

router.get('/rules', requireAuth, listStatutoryRules);
router.post('/rules', requireAuth, createStatutoryRule);
router.patch('/rules/:id', requireAuth, updateStatutoryRule);
router.delete('/rules/:id', requireAuth, deleteStatutoryRule);
router.post('/rules/seed', requireAuth, seedStatutoryRules);
router.get('/rules/reconcile', requireAuth, reconcileStatutoryComponents);

router.get('/tax-slabs', requireAuth, listTaxSlabs);
router.post('/tax-slabs', requireAuth, createTaxSlab);
router.patch('/tax-slabs/:id', requireAuth, updateTaxSlab);
router.delete('/tax-slabs/:id', requireAuth, deleteTaxSlab);

export default router;
