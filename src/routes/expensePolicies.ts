import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import { createPolicy, listPolicies, getPolicy, updatePolicy, deletePolicy } from '../controllers/expensePolicies';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Expense Policies
 *   description: >
 *     Configurable expense policy rules (owner/Admin only — same access tier
 *     as Quotations/Invoices settings). Evaluated automatically on every
 *     expense submission; see controllers/expenses.ts evaluatePolicy().
 */

/**
 * @swagger
 * /api/expense-policies:
 *   post:
 *     summary: Create a policy
 *     tags: [Expense Policies]
 *     security: [{ BearerAuth: [] }]
 *   get:
 *     summary: List policies
 *     tags: [Expense Policies]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/', requireAuth, requirePermission('expenseSetup', 'write'), createPolicy);
router.get('/', requireAuth, requirePermission('expenseSetup', 'read'), listPolicies);

/**
 * @swagger
 * /api/expense-policies/{id}:
 *   get:
 *     summary: Get a policy
 *     tags: [Expense Policies]
 *     security: [{ BearerAuth: [] }]
 *   patch:
 *     summary: Update a policy
 *     tags: [Expense Policies]
 *     security: [{ BearerAuth: [] }]
 *   delete:
 *     summary: Soft-delete (and deactivate) a policy
 *     tags: [Expense Policies]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id', requireAuth, requirePermission('expenseSetup', 'read'), getPolicy);
router.patch('/:id', requireAuth, requirePermission('expenseSetup', 'update'), updatePolicy);
router.delete('/:id', requireAuth, requirePermission('expenseSetup', 'delete'), deletePolicy);

export default router;
