import { Router } from 'express';
import { getPublicInvoice, downloadPublicInvoicePdf } from '../controllers/invoices';

// Mount with NO auth middleware, e.g.:
//   app.use('/api/public/invoices', publicInvoicesRouter);
//
// Access controlled entirely by the non-guessable `token`
// (Invoice.publicToken) — never a sequential database id (spec §26).
// No accept/reject/sign here — unlike a quotation, an invoice's only
// client-facing actions are viewing and downloading; payment recording is
// an internal action (see POST /api/invoices/:id/payment) until a payment
// gateway is integrated (spec §13 — explicitly out of scope for this phase).

const router = Router();

/**
 * @swagger
 * /api/public/invoices/{token}:
 *   get:
 *     summary: Fetch an invoice for the client-facing page (marks it Viewed on first open)
 *     tags: [Public Invoices]
 */
router.get('/:token', getPublicInvoice);

/**
 * @swagger
 * /api/public/invoices/{token}/pdf:
 *   get:
 *     summary: Download the invoice as a PDF (client-facing)
 *     tags: [Public Invoices]
 */
router.get('/:token/pdf', downloadPublicInvoicePdf);

export default router;
