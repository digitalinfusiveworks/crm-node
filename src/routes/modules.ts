import { Router } from 'express';
import { requireSuperAdmin } from '../middleware/auth';
import { listModules, createModule, updateModule, deleteModule } from '../controllers/modules';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Modules
 *   description: CRM module management — admins can add/update/disable modules
 */

/**
 * @swagger
 * /api/modules:
 *   get:
 *     summary: List all active modules
 *     tags: [Modules]
 *     description: Returns all active modules. Frontend uses this to render permission checkboxes.
 *     responses:
 *       200:
 *         description: Module list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 modules:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       _id:         { type: string }
 *                       key:         { type: string, example: leads }
 *                       label:       { type: string, example: Leads }
 *                       description: { type: string }
 *                       isActive:    { type: boolean }
 */
router.get('/', listModules);

/**
 * @swagger
 * /api/modules:
 *   post:
 *     summary: Add a new module
 *     tags: [Modules]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [key, label]
 *             properties:
 *               key:         { type: string, example: invoices }
 *               label:       { type: string, example: Invoices }
 *               description: { type: string, example: Invoice generation and tracking }
 *     responses:
 *       201:
 *         description: Module created
 *       409:
 *         description: Module key already exists
 */
router.post('/', requireSuperAdmin, createModule);

/**
 * @swagger
 * /api/modules/{id}:
 *   put:
 *     summary: Update a module
 *     tags: [Modules]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               label:       { type: string }
 *               description: { type: string }
 *               isActive:    { type: boolean }
 *     responses:
 *       200:
 *         description: Module updated
 *       404:
 *         description: Module not found
 */
router.put('/:id', requireSuperAdmin, updateModule);

/**
 * @swagger
 * /api/modules/{id}:
 *   delete:
 *     summary: Deactivate a module (super admin only)
 *     tags: [Modules]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Soft-deletes by setting isActive=false — not removed from the database.
 *       This is a platform-wide catalog shared by every workspace, so only the
 *       platform super admin may do this (not a workspace owner).
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Module deleted
 *       404:
 *         description: Module not found
 */
router.delete('/:id', requireSuperAdmin, deleteModule);

export default router;