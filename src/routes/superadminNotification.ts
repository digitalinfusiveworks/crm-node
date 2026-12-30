import { Router } from 'express';
import { requireAdminPermission } from '../middleware/adminAccess';
import { sendNotification, listSentNotifications, listRecipientOptions } from '../controllers/superadminNotification';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: SuperAdmin Notifications
 *   description: Platform announcements sent by the super admin to one workspace, a chosen group, or everyone
 */

/**
 * @swagger
 * /api/superadmin/notifications:
 *   post:
 *     summary: Send a push notification (single workspace, selected workspaces, or broadcast to all)
 *     tags: [SuperAdmin Notifications]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [recipientType, title, message]
 *             properties:
 *               recipientType:
 *                 type: string
 *                 enum: [workspace-all, selected-workspaces, broadcast-all]
 *                 description: workspace-all = every member of one workspace; selected-workspaces = a chosen group; broadcast-all = every customer
 *               workspaceId:
 *                 type: string
 *                 description: Required when recipientType = workspace-all
 *               targetWorkspaceIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Required when recipientType = selected-workspaces
 *               title:
 *                 type: string
 *                 example: Scheduled maintenance tonight
 *               message:
 *                 type: string
 *                 example: The CRM will be briefly unavailable between 11pm-11:30pm IST for scheduled maintenance.
 *               link:
 *                 type: string
 *                 description: Optional in-app route to deep-link to
 *               emailCategory:
 *                 type: string
 *                 enum: [serviceStatus, productUpdates]
 *                 description: >
 *                   Optional. Also email each target workspace's OWNER (never team members).
 *                   serviceStatus is a locked category (always delivered); productUpdates is
 *                   skipped for owners who switched "Product updates and special offers" off.
 *                   Platform emails never use the workspace's email credits. Omit for in-app only.
 *     responses:
 *       201:
 *         description: Notification sent
 *       400:
 *         description: Validation error
 *       404:
 *         description: Workspace not found
 */
// Workspace picker for the send form. Declared before '/' handlers; needs the same permission as sending.
router.get('/recipients', requireAdminPermission('notifications', 'write'), listRecipientOptions);
router.post('/', requireAdminPermission('notifications', 'write'), sendNotification);

/**
 * @swagger
 * /api/superadmin/notifications:
 *   get:
 *     summary: List push notifications sent so far
 *     tags: [SuperAdmin Notifications]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 30
 *     responses:
 *       200:
 *         description: Sent notification history
 */
router.get('/', requireAdminPermission('notifications', 'read'), listSentNotifications);

export default router;
