import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  listSalaryComponents, getSalaryComponent, createSalaryComponent, updateSalaryComponent, deleteSalaryComponent,
} from '../controllers/salaryComponents';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Salary Components
 *   description: Configurable earning/deduction/employer-contribution definitions used by Salary Structures. See PAYROLL_MODULE.md.
 */

/**
 * @swagger
 * /api/salary-components:
 *   get:
 *     summary: List salary components
 *     tags: [Salary Components]
 *     security: [{ BearerAuth: [] }]
 *   post:
 *     summary: Create a salary component (owner/Admin only)
 *     tags: [Salary Components]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/', requireAuth, listSalaryComponents);
router.post('/', requireAuth, createSalaryComponent);

/**
 * @swagger
 * /api/salary-components/{id}:
 *   get:
 *     summary: Get a salary component
 *     tags: [Salary Components]
 *     security: [{ BearerAuth: [] }]
 *   put:
 *     summary: Update a salary component
 *     tags: [Salary Components]
 *     security: [{ BearerAuth: [] }]
 *   delete:
 *     summary: Soft-delete (deactivate) a salary component
 *     tags: [Salary Components]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id', requireAuth, getSalaryComponent);
router.put('/:id', requireAuth, updateSalaryComponent);
router.delete('/:id', requireAuth, deleteSalaryComponent);

export default router;
