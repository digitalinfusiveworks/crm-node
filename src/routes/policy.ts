import { Router } from 'express';
import { requireMember, requireAuth, requireOwnerOrAdminAccess } from '../middleware/auth';
import {
  createPolicy,
  getPolicies,
  getPolicyCategories,
  updatePolicy,
  deletePolicy,
  getPolicyAcknowledgments,
  acknowledgePolicy,
} from '../controllers/policy';

const router = Router();

// ─── Admin: Policy Management ────────────────────────────────────────────────

/**
 * @swagger
 * /api/policies:
 *   post:
 *     summary: Create a policy (admin)
 *     tags: [Policies]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title, category, content]
 *             properties:
 *               title:    { type: string, example: "Work From Home Policy" }
 *               category: { type: string, example: "HR" }
 *               content:  { type: string, example: "Employees may work from home up to 2 days a week..." }
 *     responses:
 *       201:
 *         description: Policy created
 *       400:
 *         description: Validation error
 */
router.post('/', requireOwnerOrAdminAccess, createPolicy);

/**
 * @swagger
 * /api/policies:
 *   get:
 *     summary: List policies
 *     description: |
 *       Owner → flat list of all policies (active + inactive) with acknowledgment counts.
 *       Member → active policies grouped by category, with per-policy acknowledged status.
 *     tags: [Policies]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Policies list
 */
router.get('/', requireAuth, getPolicies);

/**
 * @swagger
 * /api/policies/categories:
 *   get:
 *     summary: List distinct policy categories
 *     description: Owner → categories across all policies. Member → active policies only. Useful for grouping tabs and autocomplete when creating a new policy.
 *     tags: [Policies]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of category names
 */
router.get('/categories', requireAuth, getPolicyCategories);

/**
 * @swagger
 * /api/policies/{id}:
 *   put:
 *     summary: Update a policy (admin)
 *     description: Any change to title, category, or content bumps the policy's version and invalidates every existing acknowledgment — team members will see it as unacknowledged again and must re-acknowledge. Toggling isActive alone does not.
 *     tags: [Policies]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:    { type: string }
 *               category: { type: string }
 *               content:  { type: string }
 *               isActive: { type: boolean }
 *     responses:
 *       200:
 *         description: Policy updated
 *       404:
 *         description: Not found
 */
router.put('/:id', requireOwnerOrAdminAccess, updatePolicy);

/**
 * @swagger
 * /api/policies/{id}:
 *   delete:
 *     summary: Deactivate a policy (admin)
 *     description: Sets isActive to false. The policy and its acknowledgment history are preserved, but it no longer appears on the team member side.
 *     tags: [Policies]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Policy deactivated
 *       404:
 *         description: Not found
 */
router.delete('/:id', requireOwnerOrAdminAccess, deletePolicy);

/**
 * @swagger
 * /api/policies/{id}/acknowledgments:
 *   get:
 *     summary: Acknowledgment status for a policy (admin)
 *     description: Lists every active team member and whether they've acknowledged the given policy.
 *     tags: [Policies]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Acknowledgment status list
 *       404:
 *         description: Not found
 */
router.get('/:id/acknowledgments', requireOwnerOrAdminAccess, getPolicyAcknowledgments);

// ─── Member: Acknowledge ──────────────────────────────────────────────────────

/**
 * @swagger
 * /api/policies/{id}/acknowledge:
 *   post:
 *     summary: Acknowledge a policy (member)
 *     description: Records that the current team member has read this policy's current version. Idempotent for the same version — acknowledging twice is a no-op. If the policy was edited since the member's last acknowledgment, this re-acknowledges the new version.
 *     tags: [Policies]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       201:
 *         description: Policy acknowledged
 *       200:
 *         description: Already acknowledged
 *       404:
 *         description: Not found or inactive
 */
router.post('/:id/acknowledge', requireMember, acknowledgePolicy);

export default router;