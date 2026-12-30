import { Router } from 'express';
import { paymentWebhook, razorpayLegacyWebhook, workspaceAccountWebhook } from '../controllers/paymentWebhook';

/**
 * Gateway webhooks. Mounted in index.ts at /api/webhooks with express.raw()
 * BEFORE the global JSON parser — signatures are over the exact bytes.
 * No auth middleware: each request is authenticated by its gateway signature.
 */
const router = Router();

/**
 * @swagger
 * /api/webhooks/payments/{gateway}:
 *   post:
 *     summary: Gateway webhook receiver (Razorpay, Cashfree, PayPal). Configure this URL in each gateway dashboard.
 *     description: "Razorpay — X-Razorpay-Signature (HMAC of raw body). Cashfree — x-webhook-signature + x-webhook-timestamp. PayPal — verified through PayPal's verify-webhook-signature API with PAYPAL_WEBHOOK_ID. Duplicate deliveries are acknowledged without reprocessing; failures return 500 so the gateway retries."
 *     tags: [Billing]
 *     parameters:
 *       - { in: path, name: gateway, required: true, schema: { type: string, enum: [razorpay, cashfree, paypal] } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       200: { description: Processed (or duplicate) }
 *       400: { description: Invalid signature or body }
 *       404: { description: Unknown gateway }
 *       500: { description: Processing failed — the gateway will retry }
 */
router.post('/payments/:gateway', paymentWebhook);

/**
 * @swagger
 * /api/webhooks/payments/{gateway}/{accountId}:
 *   post:
 *     summary: RESERVED for workspace-owned gateway accounts (owner → client payments). Not built — always 404.
 *     tags: [Billing]
 *     parameters:
 *       - { in: path, name: gateway, required: true, schema: { type: string } }
 *       - { in: path, name: accountId, required: true, schema: { type: string } }
 *     responses:
 *       404: { description: Not available yet }
 */
router.post('/payments/:gateway/:accountId', workspaceAccountWebhook);

/**
 * @swagger
 * /api/webhooks/razorpay:
 *   post:
 *     summary: Legacy Razorpay webhook URL (same handler as /api/webhooks/payments/razorpay) — kept so the existing dashboard setting keeps working
 *     tags: [Billing]
 *     responses:
 *       200: { description: Processed }
 */
router.post('/razorpay', razorpayLegacyWebhook);

export default router;
