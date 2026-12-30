import { Router } from 'express';
import { requireAdminPermission } from '../middleware/adminAccess';
import {
  createInquiry,
  adminListInquiries,
  adminGetInquiry,
  adminDeleteInquiry,
  adminGetUnreadCount,
} from '../controllers/contactInquiry';

const router = Router();

/**
 * @swagger
 * /api/contact-inquiries:
 *   post:
 *     summary: Submit a contact inquiry (public marketing site form)
 *     tags: [ContactInquiries]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fullName, workEmail, phone, companyName, jobRole, companySize]
 *             properties:
 *               fullName:    { type: string }
 *               workEmail:   { type: string, format: email }
 *               phone:       { type: string }
 *               companyName: { type: string }
 *               jobRole:     { type: string }
 *               companySize: { type: string }
 *               requirements: { type: array, items: { type: string } }
 *               message:     { type: string }
 *     responses:
 *       201: { description: Inquiry submitted }
 *       400: { description: Missing or invalid fields }
 */
router.post('/', createInquiry);

// ─── SuperAdmin console ────────────────────────────────────────────────────
// NOTE: /admin/unread-count must stay above /admin/:id or Express will
// swallow it as an :id param.
router.get('/admin/unread-count', requireAdminPermission('contactInquiries', 'read'), adminGetUnreadCount);
router.get('/admin', requireAdminPermission('contactInquiries', 'read'), adminListInquiries);
router.get('/admin/:id', requireAdminPermission('contactInquiries', 'read'), adminGetInquiry);
router.delete('/admin/:id', requireAdminPermission('contactInquiries', 'delete'), adminDeleteInquiry);

export default router;