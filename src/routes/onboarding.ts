import { Router } from 'express';
import { requireWorkspaceUser, requireAuth, requirePermission } from '../middleware/auth';
import {
  getMyOnboarding, updateMyOnboarding, uploadMyDocument, submitOnboarding,
  getReviewQueue, getReviewDetail, verifyItem, verifyAllOnboarding, requestCorrection, rejectOnboarding, approveOnboarding,
} from '../controllers/onboarding';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Onboarding
 *   description: >
 *     Employee onboarding — personal/contact/address/emergency-contact
 *     sections, PAN + Aadhaar (mandatory) and Driving Licence/Passport
 *     (optional) identity documents, submission, and HR/Admin/Manager
 *     verification with approve/reject/request-correction actions. Document
 *     numbers are stored masked + encrypted; no route ever returns a
 *     decrypted number.
 */

// ─── Employee self-service ──────────────────────────────────────────────────
// Unconditionally available to any authenticated workspace user, mirroring
// Attendance/Leave/WFH — every employee has their own onboarding, so it's
// not gated behind a module permission grant.
router.get('/me', requireWorkspaceUser, getMyOnboarding);
router.patch('/me', requireWorkspaceUser, updateMyOnboarding);
router.post('/me/documents', requireWorkspaceUser, uploadMyDocument);
router.post('/me/submit', requireWorkspaceUser, submitOnboarding);

// ─── HR / Admin / Manager review ────────────────────────────────────────────
// Gated behind the `onboarding` module permission; visibility is further
// tiered inside the controller (Manager → reporting subtree, Admin/owner → all).
router.get('/review-queue', requireAuth, requirePermission('onboarding', 'read'), getReviewQueue);
router.get('/:employeeId/review', requireAuth, requirePermission('onboarding', 'read'), getReviewDetail);
router.post('/:employeeId/verify', requireAuth, requirePermission('onboarding', 'update'), verifyItem);
router.post('/:employeeId/verify-all', requireAuth, requirePermission('onboarding', 'update'), verifyAllOnboarding);
router.post('/:employeeId/request-correction', requireAuth, requirePermission('onboarding', 'update'), requestCorrection);
router.post('/:employeeId/reject', requireAuth, requirePermission('onboarding', 'update'), rejectOnboarding);
router.post('/:employeeId/approve', requireAuth, requirePermission('onboarding', 'update'), approveOnboarding);

export default router;