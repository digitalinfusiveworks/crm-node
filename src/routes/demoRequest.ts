import { Router } from 'express';
import { requireAdminPermission } from '../middleware/adminAccess';
import {
  getAvailableSlots,
  createDemoRequest,
  adminListDemoRequests,
  adminGetDemoRequest,
  adminDeleteDemoRequest,
  adminGetUnreadCount,
} from '../controllers/demoRequest';

const router = Router();

/**
 * @swagger
 * /api/demo-requests/slots:
 *   get:
 *     summary: Get bookable slots for a date (public marketing site demo page)
 *     tags: [DemoRequests]
 *     parameters:
 *       - in: query
 *         name: date
 *         required: true
 *         schema: { type: string, example: "2026-09-10" }
 *     responses:
 *       200: { description: Slot list for the date }
 *       400: { description: Invalid date }
 */
router.get('/slots', getAvailableSlots);

/**
 * @swagger
 * /api/demo-requests:
 *   post:
 *     summary: Book a demo (public marketing site form)
 *     tags: [DemoRequests]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fullName, workEmail, phone, companyName, jobRole, companySize, date, slotKey]
 *             properties:
 *               fullName:      { type: string }
 *               workEmail:     { type: string, format: email }
 *               phone:         { type: string }
 *               companyName:   { type: string }
 *               jobRole:       { type: string }
 *               companySize:   { type: string }
 *               interests:     { type: array, items: { type: string } }
 *               currentSystem: { type: string }
 *               message:       { type: string }
 *               date:          { type: string, example: "2026-09-10" }
 *               slotKey:       { type: string, example: "10:00-10:45" }
 *     responses:
 *       201: { description: Demo booked }
 *       400: { description: Missing or invalid fields }
 *       409: { description: Slot already booked }
 */
router.post('/', createDemoRequest);

// ─── SuperAdmin console ────────────────────────────────────────────────────
// NOTE: /admin/unread-count must stay above /admin/:id or Express will
// swallow it as an :id param.
router.get('/admin/unread-count', requireAdminPermission('demoRequests', 'read'), adminGetUnreadCount);
router.get('/admin', requireAdminPermission('demoRequests', 'read'), adminListDemoRequests);
router.get('/admin/:id', requireAdminPermission('demoRequests', 'read'), adminGetDemoRequest);
router.delete('/admin/:id', requireAdminPermission('demoRequests', 'delete'), adminDeleteDemoRequest);

export default router;