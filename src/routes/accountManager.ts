import { Router } from 'express';
import { requireSuperAdmin } from '../middleware/auth';
import { requireAdminPermission } from '../middleware/adminAccess';
import {
  adminListAccountManagers,
  adminCreateAccountManager,
  adminUpdateAccountManager,
  adminDeleteAccountManager,
  assignAccountManager,
  adminRequestAvatarUploadUrl,
} from '../controllers/accountManager';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: AccountManager
 *   description: Platform staff who can be assigned as a workspace's dedicated point of contact
 */

/**
 * @swagger
 * /api/superadmin/account-managers:
 *   get:
 *     summary: List all account managers
 *     tags: [AccountManager]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: List of account managers with assigned-workspace counts }
 *   post:
 *     summary: Create an account manager
 *     tags: [AccountManager]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, description]
 *             properties:
 *               name:        { type: string }
 *               designation: { type: string }
 *               email:       { type: string }
 *               phone:       { type: string }
 *               description: { type: string, description: "Shown to the workspace in the introduction popup" }
 *               status:      { type: string, enum: [active, inactive] }
 *     responses:
 *       201: { description: Created }
 */
/**
 * @swagger
 * /api/superadmin/account-managers/avatar-upload-url:
 *   post:
 *     summary: Request a presigned S3 upload URL for a manager's photo
 *     tags: [AccountManager]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fileName, mimeType, sizeBytes]
 *             properties:
 *               entityId: { type: string, description: "The manager's _id, if editing an existing one" }
 *               fileName: { type: string }
 *               mimeType: { type: string }
 *               sizeBytes: { type: number }
 *     responses:
 *       201: { description: Presigned PUT URL and the object key to attach as avatarKey on create/update }
 */
router.post('/account-managers/avatar-upload-url', requireAdminPermission('accountManagers', 'write'), adminRequestAvatarUploadUrl);

router.get('/account-managers', requireAdminPermission('accountManagers', 'read'), adminListAccountManagers);
router.post('/account-managers', requireAdminPermission('accountManagers', 'write'), adminCreateAccountManager);

/**
 * @swagger
 * /api/superadmin/account-managers/{id}:
 *   put:
 *     summary: Update an account manager
 *     tags: [AccountManager]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Updated }
 *   delete:
 *     summary: Delete an account manager (blocked while assigned to any workspace)
 *     tags: [AccountManager]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Deleted }
 *       409: { description: Still assigned to one or more workspaces }
 */
router.put('/account-managers/:id', requireAdminPermission('accountManagers', 'update'), adminUpdateAccountManager);
router.delete('/account-managers/:id', requireAdminPermission('accountManagers', 'delete'), adminDeleteAccountManager);

/**
 * @swagger
 * /api/superadmin/workspaces/{id}/account-manager:
 *   put:
 *     summary: Assign (or unassign) a workspace's account manager
 *     tags: [AccountManager]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               accountManagerId: { type: string, nullable: true, description: "null to unassign" }
 *     responses:
 *       200: { description: Assigned — an introduction notification is sent to the whole workspace }
 */
router.put('/workspaces/:id/account-manager', requireSuperAdmin, assignAccountManager);

export default router;