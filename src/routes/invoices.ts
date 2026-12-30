import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import {
  createInvoice, listInvoices, getInvoice, updateInvoice,
  getDraftInvoiceTaxOptions, previewInvoiceTax, sendInvoice, cancelInvoice, voidInvoice,
  recordPayment, listPayments, voidPayment,
  downloadInvoicePdf,
} from '../controllers/invoices';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Invoices
 *   description: >
 *     Quote-to-Cash final stage: Client Directory → Service Catalog →
 *     Quotation → E-Signature → Invoice → Payment. See
 *     routes/quotations.ts for POST /quotations/:id/create-invoice (the
 *     primary way invoices get created), and routes/publicInvoices.ts for
 *     the unauthenticated client-facing view/PDF.
 */

/**
 * @swagger
 * /api/invoices:
 *   post:
 *     summary: Create an invoice directly (not from a quotation)
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [clientId, dueDate, billingAddress, items]
 *             properties:
 *               clientId: { type: string }
 *               invoiceDate: { type: string, format: date }
 *               dueDate: { type: string, format: date }
 *               billingAddress: { type: string }
 *               gstin: { type: string }
 *               currency: { type: string }
 *               paymentTerms: { type: string }
 *               notes: { type: string }
 *               terms: { type: string }
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     serviceId: { type: string }
 *                     name: { type: string }
 *                     quantity: { type: number }
 *                     unit: { type: string }
 *                     unitPrice: { type: number }
 *                     discountType: { type: string, enum: [percentage, amount] }
 *                     discountValue: { type: number }
 *                     taxRatePercent: { type: number }
 *     responses:
 *       201: { description: Invoice created }
 */
router.post('/', requireAuth, requirePermission('invoices', 'write'), createInvoice);
router.post('/tax-options', requireAuth, requirePermission('invoices', 'write'), getDraftInvoiceTaxOptions);

/**
 * @swagger
 * /api/invoices:
 *   get:
 *     summary: List invoices
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [Draft, Sent, Viewed, "Partially Paid", Paid, Overdue, Cancelled, Void] }
 *       - in: query
 *         name: clientId
 *         schema: { type: string }
 *       - in: query
 *         name: quotationNumber
 *         schema: { type: string }
 *       - in: query
 *         name: search
 *         schema: { type: string, description: "Matches invoiceNumber" }
 *     responses:
 *       200: { description: Paginated list of invoices }
 */
router.get('/', requireAuth, requirePermission('invoices', 'read'), listInvoices);

/**
 * @swagger
 * /api/invoices/{id}:
 *   get:
 *     summary: Get a single invoice (includes its payment history)
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: "Invoice with payments[]" }
 *       404: { description: Not found }
 */
router.get('/:id', requireAuth, requirePermission('invoices', 'read'), getInvoice);

/**
 * @swagger
 * /api/invoices/{id}:
 *   put:
 *     summary: Edit an invoice. Draft only — once Sent it is locked.
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Invoice updated }
 *       409: { description: Only a Draft invoice can be edited }
 */
router.put('/:id', requireAuth, requirePermission('invoices', 'update'), updateInvoice);

/**
 * @swagger
 * /api/invoices/{id}/send:
 *   post:
 *     summary: Draft → Sent. Generates the client-facing link.
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Invoice sent }
 */
router.get('/:id/tax-preview', requireAuth, requirePermission('invoices', 'read'), previewInvoiceTax);
router.post('/:id/send', requireAuth, requirePermission('invoices', 'update'), sendInvoice);

/**
 * @swagger
 * /api/invoices/{id}/cancel:
 *   post:
 *     summary: Cancel a Draft/Sent/Viewed invoice with no payments recorded
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Invoice cancelled }
 *       409: { description: "Already locked, or has payments — void instead" }
 */
router.post('/:id/cancel', requireAuth, requirePermission('invoices', 'delete'), cancelInvoice);

/**
 * @swagger
 * /api/invoices/{id}/void:
 *   post:
 *     summary: Permanently invalidate an invoice (stays in audit history)
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Invoice voided }
 */
router.post('/:id/void', requireAuth, requirePermission('invoices', 'delete'), voidInvoice);

/**
 * @swagger
 * /api/invoices/{id}/payment:
 *   post:
 *     summary: Record a payment against an invoice
 *     tags: [Invoices]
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
 *             required: [amount, paymentMethod]
 *             properties:
 *               amount: { type: number }
 *               paymentDate: { type: string, format: date }
 *               paymentMethod: { type: string, enum: ["Bank Transfer", Cash, Card, UPI, "Payment Gateway", Other] }
 *               referenceNumber: { type: string }
 *               notes: { type: string }
 *     responses:
 *       201: { description: "Payment recorded, invoice status updated" }
 *       400: { description: "Amount exceeds outstanding balance, or invalid" }
 */
router.post('/:id/payment', requireAuth, requirePermission('invoices', 'update'), recordPayment);

/**
 * @swagger
 * /api/invoices/{id}/payments:
 *   get:
 *     summary: List payments recorded against an invoice
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Payments }
 */
router.get('/:id/payments', requireAuth, requirePermission('invoices', 'read'), listPayments);

/**
 * @swagger
 * /api/invoices/{id}/payments/{paymentId}/void:
 *   post:
 *     summary: Void a previously recorded payment and recalculate the invoice balance
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: paymentId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Payment voided }
 */
router.post('/:id/payments/:paymentId/void', requireAuth, requirePermission('invoices', 'delete'), voidPayment);

/**
 * @swagger
 * /api/invoices/{id}/pdf:
 *   get:
 *     summary: Download the invoice as a PDF
 *     tags: [Invoices]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: "PDF stream, content-type application/pdf" }
 */
router.get('/:id/pdf', requireAuth, requirePermission('invoices', 'read'), downloadInvoicePdf);

export default router;