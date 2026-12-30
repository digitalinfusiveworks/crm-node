import { Router } from 'express';
import { requireWorkspaceUser, requireAnyRole, requirePermission } from '../middleware/auth';
import { requireAnyRoleOrStaff } from '../middleware/adminAccess';
import {
  createRequest,
  getRequests,
  getRequestById,
  updateRequest,
  deleteRequest,
  addComment,
  getComments,
  updateComment,
  deleteComment,
  getUnreadCount,
} from '../controllers/hireService.controller';

const router = Router();

// ─── Requests ─────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/hire-services:
 *   post:
 *     summary: Create a Hire Services request (workspace owner or permitted team member)
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [category, title, description, requestType, contactName, contactEmail, contactPhone]
 *             properties:
 *               category:    { type: string, example: "Website & Development" }
 *               title:       { type: string, example: "New company website" }
 *               description: { type: string, example: "Tell us what you want to achieve..." }
 *               requestType: { type: string, enum: [New Service, Additional Service, Consultation, Custom] }
 *               priority:    { type: string, enum: [low, normal, high, urgent], example: "normal" }
 *               preferredStartDate:     { type: string, format: date }
 *               expectedCompletionDate: { type: string, format: date }
 *               contactName:  { type: string }
 *               companyName:  { type: string }
 *               contactEmail: { type: string }
 *               contactPhone: { type: string }
 *               country:      { type: string }
 *               city:         { type: string }
 *               estimatedBudget:  { type: string }
 *               purchaseTimeline: { type: string }
 *               preferredContactMethod: { type: string, enum: [Email, Phone, WhatsApp, Video Call] }
 *               preferredContactTime:   { type: string }
 *               additionalNotes:        { type: string }
 *     responses:
 *       201:
 *         description: Request created
 *       400:
 *         description: Validation error
 */
router.post('/', requireWorkspaceUser, requirePermission('hireServices', 'write'), createRequest);

/**
 * @swagger
 * /api/hire-services/unread-count:
 *   get:
 *     summary: Get unread Hire Services request/comment count for the current user
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Unread count
 */
router.get('/unread-count', requireAnyRoleOrStaff('hireServices', 'read', 'hireServices', 'read'), getUnreadCount);

/**
 * @swagger
 * /api/hire-services:
 *   get:
 *     summary: List Hire Services requests
 *     description: |
 *       Owner → every request in their own workspace (optionally narrowed to one raiser).
 *       Super admin → requests across every workspace, optionally filtered by workspaceId.
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [open, in_progress, resolved, closed] }
 *       - in: query
 *         name: priority
 *         schema: { type: string, enum: [low, normal, high, urgent] }
 *       - in: query
 *         name: workspaceId
 *         schema: { type: string }
 *         description: Super admin only — filter to a single workspace
 *     responses:
 *       200:
 *         description: Requests list
 */
router.get('/', requireAnyRoleOrStaff('hireServices', 'read', 'hireServices', 'read'), getRequests);

/**
 * @swagger
 * /api/hire-services/{id}:
 *   get:
 *     summary: Get a Hire Services request with its comment thread
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Request and comments
 *       404:
 *         description: Not found
 */
router.get('/:id', requireAnyRoleOrStaff('hireServices', 'read', 'hireServices', 'read'), getRequestById);

/**
 * @swagger
 * /api/hire-services/{id}:
 *   put:
 *     summary: Update a Hire Services request
 *     description: |
 *       Owner → may edit request fields, only while status is still 'open'.
 *       Super admin → may update status, priority, assignedTo.
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Request updated
 *       400:
 *         description: Validation error
 *       404:
 *         description: Not found
 */
router.put('/:id', requireAnyRoleOrStaff('hireServices', 'update', 'hireServices', 'update'), updateRequest);

/**
 * @swagger
 * /api/hire-services/{id}:
 *   delete:
 *     summary: Soft-delete a Hire Services request
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Request deleted
 *       404:
 *         description: Not found
 */
router.delete('/:id', requireAnyRoleOrStaff('hireServices', 'delete', 'hireServices', 'delete'), deleteRequest);

// ─── Comments ─────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/hire-services/{id}/comments:
 *   post:
 *     summary: Add a comment to a Hire Services request
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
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
 *             required: [message]
 *             properties:
 *               message: { type: string }
 *     responses:
 *       201:
 *         description: Comment added
 *       404:
 *         description: Request not found
 */
router.post('/:id/comments', requireAnyRoleOrStaff('hireServices', 'read', 'hireServices', 'write'), addComment);

/**
 * @swagger
 * /api/hire-services/{id}/comments:
 *   get:
 *     summary: List comments on a Hire Services request
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Comments list
 *       404:
 *         description: Request not found
 */
router.get('/:id/comments', requireAnyRoleOrStaff('hireServices', 'read', 'hireServices', 'read'), getComments);

/**
 * @swagger
 * /api/hire-services/{id}/comments/{commentId}:
 *   put:
 *     summary: Edit a comment (author only)
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [message]
 *             properties:
 *               message: { type: string }
 *     responses:
 *       200:
 *         description: Comment updated
 *       403:
 *         description: Not the comment author
 *       404:
 *         description: Not found
 */
router.put('/:id/comments/:commentId', requireAnyRoleOrStaff('hireServices', 'read', 'hireServices', 'write'), updateComment);

/**
 * @swagger
 * /api/hire-services/{id}/comments/{commentId}:
 *   delete:
 *     summary: Delete a comment (author only)
 *     tags: [Hire Services]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Comment deleted
 *       403:
 *         description: Not the comment author
 *       404:
 *         description: Not found
 */
router.delete('/:id/comments/:commentId', requireAnyRoleOrStaff('hireServices', 'read', 'hireServices', 'write'), deleteComment);

export default router;