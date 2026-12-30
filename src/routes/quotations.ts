import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import {
  createQuotation, listQuotations, getQuotation, updateQuotation,
  duplicateQuotation, cancelQuotation, sendQuotation, downloadQuotationPdf,
} from '../controllers/quotations';
import { createInvoiceFromQuotation } from '../controllers/invoices';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Quotations
 *   description: >
 *     Quote-to-Cash stage 2: Client Directory → Service Catalog →
 *     Quotation → E-Signature → Invoice → Payment. See
 *     routes/publicQuotations.ts for the unauthenticated client-facing
 *     endpoints (view/accept/reject/sign).
 */

/**
 * @swagger
 * /api/quotations:
 *   post:
 *     summary: Create a Draft quotation
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [clientId, validUntil, items]
 *             properties:
 *               clientId: { type: string }
 *               quotationDate: { type: string, format: date }
 *               validUntil: { type: string, format: date }
 *               ownerId: { type: string }
 *               currency: { type: string }
 *               paymentTerms: { type: string }
 *               notes: { type: string }
 *               terms: { type: string }
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     serviceId: { type: string, description: "Optional — omit for a manual line item" }
 *                     name: { type: string }
 *                     description: { type: string }
 *                     quantity: { type: number }
 *                     unit: { type: string }
 *                     unitPrice: { type: number }
 *                     discountType: { type: string, enum: [percentage, amount] }
 *                     discountValue: { type: number }
 *                     taxRatePercent: { type: number }
 *     responses:
 *       201: { description: Quotation created }
 *       400: { description: Validation error }
 */
router.post('/', requireAuth, requirePermission('quotations', 'write'), createQuotation);

/**
 * @swagger
 * /api/quotations:
 *   get:
 *     summary: List quotations
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [Draft, Sent, Viewed, Accepted, Rejected, Expired, Cancelled] }
 *       - in: query
 *         name: clientId
 *         schema: { type: string }
 *       - in: query
 *         name: ownerId
 *         schema: { type: string }
 *       - in: query
 *         name: search
 *         schema: { type: string, description: "Matches quotationNumber" }
 *       - in: query
 *         name: page
 *         schema: { type: integer }
 *       - in: query
 *         name: limit
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Paginated list of quotations }
 */
router.get('/', requireAuth, requirePermission('quotations', 'read'), listQuotations);

/**
 * @swagger
 * /api/quotations/{id}:
 *   get:
 *     summary: Get a single quotation
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Quotation }
 *       404: { description: Not found }
 */
router.get('/:id', requireAuth, requirePermission('quotations', 'read'), getQuotation);

/**
 * @swagger
 * /api/quotations/{id}:
 *   put:
 *     summary: >
 *       Edit a quotation. Draft edits apply in place. Sent/Viewed edits
 *       freeze the current state into a new version and revert status to
 *       Draft (must be re-sent). Accepted/Rejected/Expired/Cancelled/
 *       signed quotations are locked — duplicate instead.
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Quotation updated }
 *       409: { description: Quotation is locked }
 */
router.put('/:id', requireAuth, requirePermission('quotations', 'update'), updateQuotation);

/**
 * @swagger
 * /api/quotations/{id}/send:
 *   post:
 *     summary: Draft → Sent. Freezes version 1 and generates the client-facing link.
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Quotation sent }
 *       409: { description: Only a Draft quotation can be sent }
 */
router.post('/:id/send', requireAuth, requirePermission('quotations', 'update'), sendQuotation);

/**
 * @swagger
 * /api/quotations/{id}/duplicate:
 *   post:
 *     summary: Duplicate a quotation as a new Draft
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       201: { description: Duplicate created }
 */
router.post('/:id/duplicate', requireAuth, requirePermission('quotations', 'write'), duplicateQuotation);

/**
 * @swagger
 * /api/quotations/{id}/cancel:
 *   post:
 *     summary: Cancel a quotation
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Quotation cancelled }
 *       409: { description: Already in a terminal status }
 */
router.post('/:id/cancel', requireAuth, requirePermission('quotations', 'delete'), cancelQuotation);

/**
 * @swagger
 * /api/quotations/{id}/pdf:
 *   get:
 *     summary: Download the quotation as a PDF
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: PDF stream, content-type application/pdf }
 */
router.get('/:id/pdf', requireAuth, requirePermission('quotations', 'read'), downloadQuotationPdf);

/**
 * @swagger
 * /api/quotations/{id}/create-invoice:
 *   post:
 *     summary: >
 *       Create an invoice from an Accepted quotation (spec §12). Copies
 *       client, line items, prices, discounts, taxes, and currency
 *       verbatim from the quotation; dueDate/billingAddress/gstin are
 *       invoice-specific and come from the request body.
 *     tags: [Quotations]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [dueDate]
 *             properties:
 *               dueDate: { type: string, format: date }
 *               billingAddress: { type: string }
 *               gstin: { type: string }
 *     responses:
 *       201: { description: Invoice created }
 *       409: { description: Quotation is not Accepted }
 */
router.post('/:id/create-invoice', requireAuth, requirePermission('quotations', 'update'), requirePermission('invoices', 'write'), createInvoiceFromQuotation);

export default router;