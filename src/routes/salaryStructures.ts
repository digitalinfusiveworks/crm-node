import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  listSalaryStructures, getSalaryStructure, createSalaryStructure,
  createSalaryStructureVersion, updateSalaryStructureMeta, deleteSalaryStructure,
} from '../controllers/salaryStructures';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Salary Structures
 *   description: Versioned bundles of salary components employees are assigned against. See PAYROLL_MODULE.md.
 */

/**
 * @swagger
 * /api/salary-structures:
 *   get:
 *     summary: List salary structures
 *     tags: [Salary Structures]
 *     security: [{ BearerAuth: [] }]
 *   post:
 *     summary: Create a salary structure (with its first version)
 *     tags: [Salary Structures]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/', requireAuth, listSalaryStructures);
router.post('/', requireAuth, createSalaryStructure);

/**
 * @swagger
 * /api/salary-structures/{id}:
 *   get:
 *     summary: Get a salary structure with its full version history
 *     tags: [Salary Structures]
 *     security: [{ BearerAuth: [] }]
 *   patch:
 *     summary: Update structure metadata (name/description/active)
 *     tags: [Salary Structures]
 *     security: [{ BearerAuth: [] }]
 *   delete:
 *     summary: Soft-delete a structure (blocked while in active use)
 *     tags: [Salary Structures]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id', requireAuth, getSalaryStructure);
router.patch('/:id', requireAuth, updateSalaryStructureMeta);
router.delete('/:id', requireAuth, deleteSalaryStructure);

/**
 * @swagger
 * /api/salary-structures/{id}/versions:
 *   post:
 *     summary: Add a new effective-dated version to a structure
 *     tags: [Salary Structures]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/versions', requireAuth, createSalaryStructureVersion);

export default router;
