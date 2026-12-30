import { Router } from 'express';
import mongoose from 'mongoose';
import { requireAuth, requireOwner, requirePermission } from '../middleware/auth';
import { listRoles, getRole, createRole, updateRole, deleteRole } from '../controllers/role';

const router = Router();

// A malformed :id is a clean 400, not a database cast error surfacing as a 500 (D-16).
router.param('id', (_req, res, next, id) => {
  if (!mongoose.isValidObjectId(id)) { res.status(400).json({ message: 'Invalid id' }); return; }
  next();
});

/**
 * @swagger
 * tags:
 *   name: Roles
 *   description: >
 *     Role management. Each role holds a fixed set of module permissions.
 *     Team members are assigned a role, which sets their default permissions —
 *     the inviter can still override an individual member's permissions afterward.
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     Permission:
 *       type: object
 *       properties:
 *         module:
 *           type: string
 *           example: leads
 *         permission:
 *           type: object
 *           properties:
 *             read:   { type: boolean }
 *             write:  { type: boolean }
 *             update: { type: boolean }
 *             delete: { type: boolean }
 *     Role:
 *       type: object
 *       properties:
 *         _id:         { type: string }
 *         workspaceId: { type: string }
 *         name:        { type: string, example: Manager }
 *         description: { type: string }
 *         isDefault:
 *           type: boolean
 *           description: True for the auto-seeded starter roles (Admin, Manager, Rep, Marketing, Viewer). Still fully editable/deletable.
 *         accessLevel:
 *           type: string
 *           enum: [Admin, Manager, Executive]
 *           description: Authority tier for the role, independent of its name. Defaults to Executive for custom roles.
 *         permissions:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/Permission'
 */

/**
 * @swagger
 * /api/roles:
 *   get:
 *     summary: List all roles in the workspace
 *     tags: [Roles]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Returns every role for the current workspace. On first call, if the workspace
 *       has no roles yet, five starter roles (Admin, Manager, Rep, Marketing, Viewer)
 *       are auto-seeded with sensible default permissions. Frontend uses each role's
 *       `permissions` array to pre-fill the permission checkboxes when inviting a member.
 *     responses:
 *       200:
 *         description: Role list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 roles:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Role'
 */
router.get('/', requireAuth, requirePermission('team', 'read'), listRoles);

/**
 * @swagger
 * /api/roles/{id}:
 *   get:
 *     summary: Get a single role
 *     tags: [Roles]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Role
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 role:
 *                   $ref: '#/components/schemas/Role'
 *       404:
 *         description: Role not found
 */
router.get('/:id', requireAuth, requirePermission('team', 'read'), getRole);

/**
 * @swagger
 * /api/roles:
 *   post:
 *     summary: Create a custom role
 *     tags: [Roles]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:        { type: string, example: Support Agent }
 *               description: { type: string, example: Handles inbound support tickets }
 *               accessLevel:
 *                 type: string
 *                 enum: [Admin, Manager, Executive]
 *                 description: Authority tier for the role. Defaults to Executive if omitted.
 *               permissions:
 *                 type: array
 *                 description: Missing modules default to all-false
 *                 items:
 *                   $ref: '#/components/schemas/Permission'
 *           examples:
 *             support_role:
 *               summary: Custom role with limited permissions
 *               value:
 *                 name: Support Agent
 *                 description: Read/write on leads and contacts only
 *                 accessLevel: Executive
 *                 permissions:
 *                   - module: leads
 *                     permission: { read: true, write: true, update: true, delete: false }
 *                   - module: contacts
 *                     permission: { read: true, write: false, update: false, delete: false }
 *     responses:
 *       201:
 *         description: Role created
 *       409:
 *         description: A role with this name already exists in the workspace
 */
router.post('/', requireAuth, requirePermission('team', 'write'), createRole);

/**
 * @swagger
 * /api/roles/{id}:
 *   put:
 *     summary: Update a role
 *     tags: [Roles]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Updating a role's permissions changes access for every team member currently
 *       assigned to it (unless a member has been given custom, per-member overrides).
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
 *               name:        { type: string }
 *               description: { type: string }
 *               accessLevel:
 *                 type: string
 *                 enum: [Admin, Manager, Executive]
 *               permissions:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/Permission'
 *     responses:
 *       200:
 *         description: Role updated
 *       404:
 *         description: Role not found
 *       409:
 *         description: A role with this name already exists in the workspace
 */
router.put('/:id', requireAuth, requirePermission('team', 'update'), updateRole);

/**
 * @swagger
 * /api/roles/{id}:
 *   delete:
 *     summary: Soft-delete a role (owner only)
 *     tags: [Roles]
 *     security:
 *       - BearerAuth: []
 *     description: Marks the role as deleted (isDeleted=true), freeing its name for reuse — not removed from the database. Blocked if any team member is currently assigned to this role — reassign them first.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Role deleted
 *       404:
 *         description: Role not found
 *       409:
 *         description: Role is still assigned to one or more team members
 */
router.delete('/:id', requireOwner, deleteRole);

export default router;