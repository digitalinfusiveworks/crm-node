import { Router } from 'express';
import { requireAuth, requireWorkspaceUser } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { verify } from '../controllers/emailVerification';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Email Verification
 *   description: Check an email address with Amazon SES Email Validation. The result is advice only.
 */

/**
 * @swagger
 * /api/email-verification/verify:
 *   post:
 *     summary: Verify one email address
 *     description: >
 *       Takes workspace email credits only when AWS is actually asked (cached answers, known bounces and bad
 *       syntax are free). `status` is deliverable, risky, undeliverable or unknown; `reason` says why it is
 *       unknown (disabled, insufficient_credits, unavailable). Show `warning` when it is not null.
 *     tags: [Email Verification]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, example: asha@example.com }
 *     responses:
 *       200: { description: "{ result: { email, status, reason, disposable, roleAddress, randomInput, warning, creditsUsed } }" }
 *       400: { description: email missing or too long }
 *       401: { description: Not signed in }
 *       429: { description: More than 30 checks a minute in this workspace }
 */
router.post(
  '/verify',
  requireAuth,
  requireWorkspaceUser,
  rateLimit({ name: 'emailVerify', windowMs: 60_000, max: 30, key: (req) => String((req as any).workspaceId) }),
  verify,
);

export default router;
