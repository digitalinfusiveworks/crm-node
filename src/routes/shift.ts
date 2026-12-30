import { Router } from 'express';
import { requireOwnerOrAdminAccess } from '../middleware/auth';
import { createShift, listShifts, updateShift, deleteShift, assignShift } from '../controllers/shift';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Shifts
 *   description: Work-shift management (owner only)
 */

/**
 * @swagger
 * /api/shifts:
 *   post:
 *     summary: Create a shift
 *     tags: [Shifts]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, startTime, endTime]
 *             properties:
 *               name:
 *                 type: string
 *                 example: Morning Shift
 *               startTime:
 *                 type: string
 *                 example: "09:00"
 *                 description: 24h HH:MM
 *               endTime:
 *                 type: string
 *                 example: "18:00"
 *                 description: 24h HH:MM
 *               workDays:
 *                 type: array
 *                 items:
 *                   type: integer
 *                 example: [1,2,3,4,5]
 *                 description: "0=Sun, 1=Mon … 6=Sat. Defaults to [1,2,3,4,5]"
 *               gracePeriodMinutes:
 *                 type: integer
 *                 example: 10
 *                 description: Minutes after shift start before marking late. Defaults to 0.
 *               isDefault:
 *                 type: boolean
 *                 example: false
 *                 description: Mark as the workspace default (only one default allowed)
 *           examples:
 *             general:
 *               summary: General shift (default)
 *               value:
 *                 name: General Shift
 *                 startTime: "09:00"
 *                 endTime: "18:00"
 *                 isDefault: true
 *             morning_with_grace:
 *               summary: Morning shift with 10-min grace
 *               value:
 *                 name: Morning Shift
 *                 startTime: "08:00"
 *                 endTime: "17:00"
 *                 gracePeriodMinutes: 10
 *     responses:
 *       201:
 *         description: Shift created
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Owner access required
 */
router.post('/', requireOwnerOrAdminAccess, createShift);

/**
 * @swagger
 * /api/shifts:
 *   get:
 *     summary: List all shifts in the workspace
 *     tags: [Shifts]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Array of shifts (default shift listed first)
 */
router.get('/', requireOwnerOrAdminAccess, listShifts);

/**
 * @swagger
 * /api/shifts/{id}:
 *   put:
 *     summary: Update a shift
 *     tags: [Shifts]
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
 *               name:               { type: string }
 *               startTime:          { type: string, example: "09:00" }
 *               endTime:            { type: string, example: "18:00" }
 *               workDays:           { type: array, items: { type: integer } }
 *               gracePeriodMinutes: { type: integer }
 *               isDefault:          { type: boolean }
 *     responses:
 *       200:
 *         description: Shift updated
 *       404:
 *         description: Shift not found
 */
router.put('/:id', requireOwnerOrAdminAccess, updateShift);

/**
 * @swagger
 * /api/shifts/{id}:
 *   delete:
 *     summary: Soft-delete a shift
 *     tags: [Shifts]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Marks the shift as deleted (isDeleted=true) and unassigns it from all team members
 *       — not removed from the database. Those members will fall back to the workspace default shift.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Shift deleted
 *       404:
 *         description: Shift not found
 */
router.delete('/:id', requireOwnerOrAdminAccess, deleteShift);

/**
 * @swagger
 * /api/shifts/assign/{memberId}:
 *   patch:
 *     summary: Assign (or remove) a shift for a team member
 *     tags: [Shifts]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: memberId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               shiftId:
 *                 type: string
 *                 nullable: true
 *                 description: Pass null to revert the member to the workspace default shift
 *           examples:
 *             assign:
 *               summary: Assign a specific shift
 *               value:
 *                 shiftId: "64f1a2b3c4d5e6f7a8b9c0d0"
 *             revert_to_default:
 *               summary: Remove custom assignment (use default)
 *               value:
 *                 shiftId: null
 *     responses:
 *       200:
 *         description: Shift assigned or removed
 *       404:
 *         description: Member or shift not found
 */
router.patch('/assign/:memberId', requireOwnerOrAdminAccess, assignShift);

export default router;