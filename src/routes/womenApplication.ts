import { Router } from 'express';
import { requireAdminPermission } from '../middleware/adminAccess';
import { rateLimit } from '../middleware/rateLimit';
import {
  createApplication,
  adminListApplications,
  adminGetApplication,
  adminDeleteApplication,
  adminGetUnreadCount,
} from '../controllers/womenApplication';

const router = Router();

// Public form: cap submissions per visitor so it can't be used to flood the inbox.
const submitLimiter = rateLimit({
  name: 'women-applications', windowMs: 60 * 60_000, max: 10, code: 'RATE_LIMITED',
  message: 'Too many submissions — please try again later.',
});

/**
 * @swagger
 * /api/women-applications:
 *   post:
 *     summary: Submit an application to the Women Entrepreneurs support program (public marketing site form)
 *     tags: [WomenApplications]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fullName, email, phone, city, businessName, industry, role, startDate, teamSize, description, challenge, consent]
 *             properties:
 *               fullName:     { type: string }
 *               email:        { type: string, format: email }
 *               phone:        { type: string }
 *               city:         { type: string }
 *               businessName: { type: string }
 *               industry:     { type: string }
 *               role:         { type: string }
 *               startDate:    { type: string, format: date }
 *               website:      { type: string }
 *               teamSize:     { type: string }
 *               description:  { type: string }
 *               challenge:    { type: string }
 *               social:       { type: string }
 *               consent:      { type: boolean }
 *     responses:
 *       201: { description: Application submitted }
 *       400: { description: Missing or invalid fields }
 *       409: { description: This email has already applied }
 *       429: { description: Too many submissions }
 */
router.post('/', submitLimiter, createApplication);

// ─── Admin console ─────────────────────────────────────────────────────────
// NOTE: /admin/unread-count must stay above /admin/:id or Express will
// swallow it as an :id param.
router.get('/admin/unread-count', requireAdminPermission('womenApplications', 'read'), adminGetUnreadCount);
router.get('/admin', requireAdminPermission('womenApplications', 'read'), adminListApplications);
router.get('/admin/:id', requireAdminPermission('womenApplications', 'read'), adminGetApplication);
router.delete('/admin/:id', requireAdminPermission('womenApplications', 'delete'), adminDeleteApplication);

export default router;
