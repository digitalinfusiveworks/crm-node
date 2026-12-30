import { Router } from 'express';
import {
  getPublicQuotation, acceptPublicQuotation, rejectPublicQuotation,
  signPublicQuotation, declinePublicSignature, downloadPublicQuotationPdf,
} from '../controllers/quotations';

// Mount with NO auth middleware, e.g.:
//   app.use('/api/public/quotations', publicQuotationsRouter);
//
// Powers the secure client-facing quotation page (spec §7, §26). Access is
// controlled entirely by the non-guessable `token` (Quotation.publicToken)
// in the URL — never a sequential database id. Every handler re-validates
// the quotation's current status server-side before mutating it, since a
// client can revisit/resend requests to this link at any time.

const router = Router();

/**
 * @swagger
 * /api/public/quotations/{token}:
 *   get:
 *     summary: Fetch a quotation for the client-facing page (marks it Viewed on first open)
 *     tags: [Public Quotations]
 */
router.get('/:token', getPublicQuotation);

/**
 * @swagger
 * /api/public/quotations/{token}/accept:
 *   post:
 *     summary: Client accepts the quotation (without signing)
 *     tags: [Public Quotations]
 */
router.post('/:token/accept', acceptPublicQuotation);

/**
 * @swagger
 * /api/public/quotations/{token}/reject:
 *   post:
 *     summary: Client rejects the quotation
 *     tags: [Public Quotations]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason: { type: string }
 */
router.post('/:token/reject', rejectPublicQuotation);

/**
 * @swagger
 * /api/public/quotations/{token}/sign:
 *   post:
 *     summary: Client accepts & e-signs the quotation. Locks it once signed.
 *     tags: [Public Quotations]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [signerName, signerEmail]
 *             properties:
 *               signerName: { type: string }
 *               signerEmail: { type: string }
 *               signatureDataUrl: { type: string, description: "Optional base64 signature image/data" }
 */
router.post('/:token/sign', signPublicQuotation);

/**
 * @swagger
 * /api/public/quotations/{token}/decline-signature:
 *   post:
 *     summary: Client declines to sign (distinct from rejecting the quotation outright)
 *     tags: [Public Quotations]
 */
router.post('/:token/decline-signature', declinePublicSignature);

/**
 * @swagger
 * /api/public/quotations/{token}/pdf:
 *   get:
 *     summary: Download the quotation as a PDF (client-facing)
 *     tags: [Public Quotations]
 */
router.get('/:token/pdf', downloadPublicQuotationPdf);

export default router;
