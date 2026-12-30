import { Router } from 'express';
import { requireAuth, requirePermission, requireAnyPermission } from '../middleware/auth';
import {
  createExpenseCategory, listExpenseCategories, updateExpenseCategory, deleteExpenseCategory,
} from '../controllers/expenseCategories';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Expense Categories
 *   description: Configurable expense categories/subcategories (one level of nesting via parentId).
 */

/**
 * @swagger
 * /api/expense-categories:
 *   post:
 *     summary: Create a category or subcategory
 *     tags: [Expense Categories]
 *     security: [{ BearerAuth: [] }]
 *   get:
 *     summary: List categories (nested with subCategories, plus a flat array)
 *     tags: [Expense Categories]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/', requireAuth, requirePermission('expenseSetup', 'write'), createExpenseCategory);
router.get('/', requireAuth, requireAnyPermission(['expenses', 'read'], ['expenseSetup', 'read'], ['expenseAll', 'read'], ['expenseApprovals', 'read']), listExpenseCategories);

/**
 * @swagger
 * /api/expense-categories/{id}:
 *   patch:
 *     summary: Update a category
 *     tags: [Expense Categories]
 *     security: [{ BearerAuth: [] }]
 *   delete:
 *     summary: Soft-delete a category (blocked if it has subcategories or is in use)
 *     tags: [Expense Categories]
 *     security: [{ BearerAuth: [] }]
 */
router.patch('/:id', requireAuth, requirePermission('expenseSetup', 'update'), updateExpenseCategory);
router.delete('/:id', requireAuth, requirePermission('expenseSetup', 'delete'), deleteExpenseCategory);

export default router;
