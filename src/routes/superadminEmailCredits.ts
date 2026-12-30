import { Router } from 'express';
import { requireSuperAdmin } from '../middleware/auth';
import { superadminGetCredits, superadminAdjustCredits } from '../controllers/emailNotifications';

const router = Router();

/**
 * @swagger
 * /api/superadmin/email-credits/{workspaceId}:
 *   get:
 *     summary: View a workspace's email credit balance (super admin)
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ credits }' }
 *       404: { description: Workspace not found }
 */
router.get('/:workspaceId', requireSuperAdmin, superadminGetCredits);

/**
 * @swagger
 * /api/superadmin/email-credits/{workspaceId}/adjust:
 *   post:
 *     summary: Top up (or correct) a workspace's purchased email credits (super admin). Stand-in for paid top-ups until billing exists.
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount]
 *             properties:
 *               amount: { type: integer, example: 1000, description: Positive adds credits, negative removes purchased credits }
 *               note: { type: string, example: 'Paid top-up, invoice 123' }
 *     responses:
 *       200: { description: '{ message, credits }' }
 *       400: { description: Invalid amount }
 *       404: { description: Workspace not found }
 */
router.post('/:workspaceId/adjust', requireSuperAdmin, superadminAdjustCredits);

export default router;
