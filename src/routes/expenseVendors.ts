import { Router } from 'express';
import { requireAuth, requirePermission, requireAnyPermission } from '../middleware/auth';
import { createVendor, listVendors, getVendor, updateVendor, deleteVendor } from '../controllers/expenseVendors';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Expense Vendors
 *   description: Vendor/payee master used by expenses. Duplicate-checked by name on create (200 + duplicate:true like Client Directory).
 */

/**
 * @swagger
 * /api/expense-vendors:
 *   post:
 *     summary: Create a vendor
 *     tags: [Expense Vendors]
 *     security: [{ BearerAuth: [] }]
 *   get:
 *     summary: List/search vendors
 *     tags: [Expense Vendors]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/', requireAuth, requirePermission('expenseSetup', 'write'), createVendor);
router.get('/', requireAuth, requireAnyPermission(['expenses', 'read'], ['expenseSetup', 'read'], ['expenseAll', 'read'], ['expenseApprovals', 'read']), listVendors);

/**
 * @swagger
 * /api/expense-vendors/{id}:
 *   get:
 *     summary: Get a vendor + recent expense history
 *     tags: [Expense Vendors]
 *     security: [{ BearerAuth: [] }]
 *   patch:
 *     summary: Update a vendor
 *     tags: [Expense Vendors]
 *     security: [{ BearerAuth: [] }]
 *   delete:
 *     summary: Soft-delete a vendor (blocked if in use — set Inactive instead)
 *     tags: [Expense Vendors]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id', requireAuth, requireAnyPermission(['expenses', 'read'], ['expenseSetup', 'read'], ['expenseAll', 'read'], ['expenseApprovals', 'read']), getVendor);
router.patch('/:id', requireAuth, requirePermission('expenseSetup', 'update'), updateVendor);
router.delete('/:id', requireAuth, requirePermission('expenseSetup', 'delete'), deleteVendor);

export default router;
