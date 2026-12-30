import { Router } from 'express';
import { requireOwner, requireWorkspaceUser, requireAnyRole, requirePermission } from '../middleware/auth';
import { requireAnyRoleOrStaff } from '../middleware/adminAccess';
import {
  createTicket,
  getTickets,
  getTicketById,
  updateTicket,
  deleteTicket,
  addComment,
  getComments,
  updateComment,
  deleteComment,
  getUnreadCount, 
} from '../controllers/supportTicket';

const router = Router();

// ─── Tickets ──────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/support-tickets:
 *   post:
 *     summary: Create a support ticket (workspace owner or permitted team member)
 *     tags: [Support Tickets]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [subject, description, category]
 *             properties:
 *               subject:     { type: string, example: "Unable to export leads to CSV" }
 *               description: { type: string, example: "Clicking export throws a 500 error on the Leads page." }
 *               category:    { type: string, example: "Bug" }
 *               priority:    { type: string, enum: [low, medium, high, urgent], example: "high" }
 *     responses:
 *       201:
 *         description: Ticket created
 *       400:
 *         description: Validation error
 */
router.post('/', requireWorkspaceUser, requirePermission('support', 'write'), createTicket);

/**
 * @swagger
 * /api/support-tickets/unread-count:
 *   get:
 *     summary: Get unread support ticket/comment count for the current user
 *     description: Returns the count of unread tickets or comments relevant to the authenticated user (owner, team member, or super admin).
 *     tags: [Support Tickets]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Unread count
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 unreadCount: { type: integer, example: 3 }
 */
router.get('/unread-count', requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'read'), getUnreadCount);

/**
 * @swagger
 * /api/support-tickets:
 *   get:
 *     summary: List support tickets
 *     description: |
 *       Owner → every ticket in their own workspace (optionally narrowed to one

 *       Super admin → tickets across every workspace, optionally filtered by workspaceId.
 *     tags: [Support Tickets]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [open, in_progress, resolved, closed] }
 *       - in: query
 *         name: priority
 *         schema: { type: string, enum: [low, medium, high, urgent] }
 *       - in: query
 *         name: workspaceId
 *         schema: { type: string }
 *         description: Super admin only — filter to a single workspace
 *     responses:
 *       200:
 *         description: Tickets list
 */
router.get('/', requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'read'), getTickets);

/**
 * @swagger
 * /api/support-tickets/{id}:
 *   get:
 *     summary: Get a ticket with its comment thread
 *     tags: [Support Tickets]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Ticket and comments
 *       404:
 *         description: Not found
 */
router.get('/:id', requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'read'), getTicketById);

/**
 * @swagger
 * /api/support-tickets/{id}:
 *   put:
 *     summary: Update a ticket
 *     description: |
 *       Owner → may edit subject/description/category/priority, only while status is still 'open'.
 *       Super admin → may update status, priority, category, assignedTo.
 *     tags: [Support Tickets]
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
 *               subject:     { type: string }
 *               description: { type: string }
 *               category:    { type: string }
 *               priority:    { type: string, enum: [low, medium, high, urgent] }
 *               status:      { type: string, enum: [open, in_progress, resolved, closed] }
 *               assignedTo:  { type: string, description: "Super admin id — super admin only" }
 *     responses:
 *       200:
 *         description: Ticket updated
 *       400:
 *         description: Validation error
 *       404:
 *         description: Not found
 */
router.put('/:id', requireAnyRoleOrStaff('support', 'update', 'supportTickets', 'update'), updateTicket);

/**
 * @swagger
 * /api/support-tickets/{id}:
 *   delete:
 *     summary: Soft-delete a ticket
 *     description: Marks the ticket as deleted (isDeleted=true) — hidden from lists but not removed from the database. Owner can delete any ticket in their workspace; a member can only delete tickets they created; super admin can delete any.
 *     tags: [Support Tickets]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Ticket deleted
 *       404:
 *         description: Not found
 */
router.delete('/:id', requireAnyRoleOrStaff('support', 'delete', 'supportTickets', 'delete'), deleteTicket);

// ─── Comments ─────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/support-tickets/{id}/comments:
 *   post:
 *     summary: Add a comment to a ticket
 *     description: Either the workspace owner or the super admin can comment on a ticket.
 *     tags: [Support Tickets]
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
 *               message: { type: string, example: "We've identified the cause and are pushing a fix today." }
 *     responses:
 *       201:
 *         description: Comment added
 *       404:
 *         description: Ticket not found
 */
router.post('/:id/comments', requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'write'), addComment);

/**
 * @swagger
 * /api/support-tickets/{id}/comments:
 *   get:
 *     summary: List comments on a ticket
 *     tags: [Support Tickets]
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
 *         description: Ticket not found
 */
router.get('/:id/comments', requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'read'), getComments);

/**
 * @swagger
 * /api/support-tickets/{id}/comments/{commentId}:
 *   put:
 *     summary: Edit a comment (author only)
 *     tags: [Support Tickets]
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
router.put('/:id/comments/:commentId', requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'write'), updateComment);

/**
 * @swagger
 * /api/support-tickets/{id}/comments/{commentId}:
 *   delete:
 *     summary: Delete a comment (author only)
 *     tags: [Support Tickets]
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
router.delete('/:id/comments/:commentId', requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'write'), deleteComment);

export default router;