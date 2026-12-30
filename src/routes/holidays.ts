import { Router } from 'express';
import { requireAuth, requireOwnerOrAdminAccess } from '../middleware/auth';
import { listHolidays, createHoliday, updateHoliday, deleteHoliday } from '../controllers/holidays';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Holidays
 *   description: >
 *     Workspace holiday calendar. A holiday is not a working day — leave days
 *     that fall on it are not deducted, nobody is marked absent, and payroll
 *     does not count it. Everyone signed in can read; only the owner or an
 *     Admin-accessLevel member can add, edit or delete.
 */

/**
 * @swagger
 * /api/holidays:
 *   get:
 *     summary: List holidays for a year (?year=2026) or a range (?from=&to=)
 *     tags: [Holidays]
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     summary: "Add a holiday (body: date YYYY-MM-DD, name, type gazetted|flexi, description?) (owner/Admin)"
 *     tags: [Holidays]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/',  requireAuth,                  listHolidays);
router.post('/', requireOwnerOrAdminAccess,    createHoliday);

/**
 * @swagger
 * /api/holidays/{id}:
 *   put:
 *     summary: Edit a holiday's date / name / description (owner/Admin)
 *     tags: [Holidays]
 *     security: [{ bearerAuth: [] }]
 *   delete:
 *     summary: Delete a holiday (owner/Admin)
 *     tags: [Holidays]
 *     security: [{ bearerAuth: [] }]
 */
router.put('/:id',    requireOwnerOrAdminAccess, updateHoliday);
router.delete('/:id', requireOwnerOrAdminAccess, deleteHoliday);

export default router;