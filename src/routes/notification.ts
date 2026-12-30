import { Router } from 'express';
import { requireWorkspaceUser } from '../middleware/auth';
import {
  listNotifications, getUnreadCount, markRead, markAllRead,
  watch, unwatch, getWatchStatus,
} from '../controllers/notification';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Notifications
 *   description: In-app notification feed (push from SuperAdmin + system activity alerts) and per-record Watch/Follow
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     Notification:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         workspaceId:
 *           type: string
 *           nullable: true
 *         recipientType:
 *           type: string
 *           enum: [user, explicit-list, workspace-all, selected-workspaces, broadcast-all]
 *         source:
 *           type: string
 *           enum: [push, activity]
 *         senderType:
 *           type: string
 *           enum: [superadmin, system]
 *         title:
 *           type: string
 *         message:
 *           type: string
 *         link:
 *           type: string
 *           nullable: true
 *           description: Frontend route to deep-link to when this notification is clicked
 *         meta:
 *           type: object
 *           properties:
 *             module:
 *               type: string
 *             entityId:
 *               type: string
 *             event:
 *               type: string
 *         read:
 *           type: boolean
 *           description: Whether the current user has read this notification
 *         createdAt:
 *           type: string
 *           format: date-time
 */

/**
 * @swagger
 * /api/notifications:
 *   get:
 *     summary: List my notification feed (push + activity, newest first), with filters
 *     description: >
 *       Recipient is always resolved from the JWT (owner/member) — there is no userId
 *       param. All filters below are optional and combine with AND.
 *     tags: [Notifications]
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
 *           maximum: 100
 *       - in: query
 *         name: modules
 *         schema:
 *           type: string
 *         description: >
 *           Comma-separated list matched against meta.module: lead, deal, supportTicket,
 *           leaveRequest, attendanceCorrection, wfhRequest, form, appointmentForm.
 *           Pass "general" to include notifications with no module (push sends, policy
 *           broadcasts, team/role/shift changes). e.g. modules=lead,deal,general
 *       - in: query
 *         name: from
 *         schema:
 *           type: string
 *           format: date
 *         description: Start of date range (YYYY-MM-DD, inclusive, IST calendar day), matched against createdAt.
 *       - in: query
 *         name: to
 *         schema:
 *           type: string
 *           format: date
 *         description: End of date range (YYYY-MM-DD, inclusive, IST calendar day), matched against createdAt.
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [read, unread]
 *         description: Omit to return both.
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Case-insensitive substring match against title or message.
 *     responses:
 *       200:
 *         description: Paginated, filtered notification feed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:
 *                   type: integer
 *                 page:
 *                   type: integer
 *                 limit:
 *                   type: integer
 *                 notifications:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Notification'
 *       400:
 *         description: Invalid modules/from/to/status value
 */
router.get('/', requireWorkspaceUser, listNotifications);

/**
 * @swagger
 * /api/notifications/unread-count:
 *   get:
 *     summary: Unread notification count for the badge
 *     tags: [Notifications]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Unread count
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 unreadCount:
 *                   type: integer
 */
router.get('/unread-count', requireWorkspaceUser, getUnreadCount);

/**
 * @swagger
 * /api/notifications/read-all:
 *   put:
 *     summary: Mark all of my current notifications as read
 *     tags: [Notifications]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: All marked as read
 */
router.put('/read-all', requireWorkspaceUser, markAllRead);

/**
 * @swagger
 * /api/notifications/{id}/read:
 *   put:
 *     summary: Mark a single notification as read
 *     tags: [Notifications]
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
 *         description: Marked as read
 *       404:
 *         description: Notification not found
 */
router.put('/:id/read', requireWorkspaceUser, markRead);

/**
 * @swagger
 * /api/notifications/watch:
 *   post:
 *     summary: Follow a record — get notified of all future activity on it
 *     description: "Available modules: lead, deal, supportTicket, leaveRequest, attendanceCorrection, form."
 *     tags: [Notifications]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [module, entityId]
 *             properties:
 *               module:
 *                 type: string
 *                 enum: [lead, deal, supportTicket, leaveRequest, attendanceCorrection, form]
 *               entityId:
 *                 type: string
 *     responses:
 *       200:
 *         description: Now watching
 */
router.post('/watch', requireWorkspaceUser, watch);

/**
 * @swagger
 * /api/notifications/watch/{module}/{entityId}:
 *   get:
 *     summary: Check whether I'm watching a record
 *     tags: [Notifications]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: module
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: entityId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Watch status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 watching:
 *                   type: boolean
 *   delete:
 *     summary: Unfollow a record
 *     tags: [Notifications]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: module
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: entityId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: No longer watching
 */
router.get('/watch/:module/:entityId', requireWorkspaceUser, getWatchStatus);
router.delete('/watch/:module/:entityId', requireWorkspaceUser, unwatch);

export default router;
