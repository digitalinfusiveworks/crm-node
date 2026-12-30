import { Router } from 'express';
import { requireAuth, requirePermission, requireAnyPermission } from '../middleware/auth';
import {
  createExpense, listExpenses, getExpense, updateExpense, deleteExpense,
  submitExpense, approveExpense, rejectExpense,
  processReimbursement, markReimbursementPaid, markReimbursementFailed, cancelReimbursement,
  attachDocument, removeDocument, addComment, deleteComment, getDashboard,
} from '../controllers/expenses';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Expenses
 *   description: >
 *     Centralized expense register — covers both employee reimbursement
 *     claims and company expenses entered directly by HR/Manager/Admin/
 *     Finance. See handover doc "HR — Expense Management" for the full spec;
 *     this pass implements Phases 1-4 (foundation, employee claims, company
 *     expenses, policies/approval/reimbursement) plus a dashboard
 *     aggregation endpoint. Recurring expenses, budgets, CA sharing, the
 *     export center and a dedicated reports module are tracked separately.
 */

/**
 * @swagger
 * /api/expenses/dashboard:
 *   get:
 *     summary: Aggregate KPIs + breakdowns for the Expense Dashboard (no raw rows)
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: dateFrom
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: dateTo
 *         schema: { type: string, format: date }
 */
// Dashboard aggregates EVERY employee's expenses workspace-wide — owner/Admin
// only (matches the "All Expenses"/"Approvals" screens' OwnerOrAdminRoute
// gate on the frontend). A plain member's expenses:read is only meant to
// power "My Expenses" (their own records), never this aggregate view.
router.get('/dashboard', requireAuth, requireAnyPermission(['expenseAll', 'read'], ['expenseApprovals', 'read']), getDashboard);

/**
 * @swagger
 * /api/expenses:
 *   post:
 *     summary: Create an expense (DRAFT, or pass submit:true to submit immediately)
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 *   get:
 *     summary: List/search/filter expenses (All Expenses, My Expenses via ?mine=true, Approvals via ?status=UNDER_REVIEW)
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/', requireAuth, requirePermission('expenses', 'write'), createExpense);
router.get('/', requireAuth, requireAnyPermission(['expenses', 'read'], ['expenseAll', 'read'], ['expenseApprovals', 'read']), listExpenses);

/**
 * @swagger
 * /api/expenses/{id}:
 *   get:
 *     summary: Get a single expense with resolved document URLs
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 *   patch:
 *     summary: Update a DRAFT or REJECTED expense
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 *   delete:
 *     summary: Soft-delete a DRAFT expense
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id', requireAuth, requireAnyPermission(['expenses', 'read'], ['expenseAll', 'read'], ['expenseApprovals', 'read']), getExpense);
router.patch('/:id', requireAuth, requirePermission('expenses', 'update'), updateExpense);
router.delete('/:id', requireAuth, requirePermission('expenses', 'delete'), deleteExpense);

/**
 * @swagger
 * /api/expenses/{id}/submit:
 *   post:
 *     summary: Submit a DRAFT (or resubmit a REJECTED) expense — runs policy validation
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/submit', requireAuth, requirePermission('expenses', 'write'), submitExpense);

/**
 * @swagger
 * /api/expenses/{id}/approve:
 *   post:
 *     summary: Approve an expense (owner/Admin only — never the submitter/employee themselves)
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 * /api/expenses/{id}/reject:
 *   post:
 *     summary: Reject an expense with a required reason
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 */
// Approve/reject authority is owner/Admin-only — deliberately NOT gated by
// requirePermission('expenses','update'), because that permission is also
// what lets a plain member edit/resubmit their OWN rejected claim
// (updateExpense). Reusing it here would mean granting someone edit access
// to their own claims accidentally also gave them approval power over
// everyone else's. isSelfApproval() in the controller additionally blocks
// an Admin from approving/rejecting their own expense either way.
router.post('/:id/approve', requireAuth, requirePermission('expenseApprovals', 'update'), approveExpense);
router.post('/:id/reject', requireAuth, requirePermission('expenseApprovals', 'update'), rejectExpense);

/**
 * @swagger
 * /api/expenses/{id}/reimbursement/process:
 *   post:
 *     summary: Move payment/reimbursement to PROCESSING
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 * /api/expenses/{id}/reimbursement/mark-paid:
 *   post:
 *     summary: Mark payment/reimbursement PAID (paymentReference required)
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 * /api/expenses/{id}/reimbursement/mark-failed:
 *   post:
 *     summary: Mark payment/reimbursement FAILED
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 * /api/expenses/{id}/reimbursement/cancel:
 *   post:
 *     summary: Cancel a pending/processing/failed payment/reimbursement
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 */
// Payment/reimbursement actions move real money — owner/Admin only, same
// reasoning as approve/reject above.
router.post('/:id/reimbursement/process',    requireAuth, requirePermission('expenseApprovals', 'write'), processReimbursement);
router.post('/:id/reimbursement/mark-paid',  requireAuth, requirePermission('expenseApprovals', 'write'), markReimbursementPaid);
router.post('/:id/reimbursement/mark-failed', requireAuth, requirePermission('expenseApprovals', 'write'), markReimbursementFailed);
router.post('/:id/reimbursement/cancel',     requireAuth, requirePermission('expenseApprovals', 'write'), cancelReimbursement);

/**
 * @swagger
 * /api/expenses/{id}/documents:
 *   post:
 *     summary: Attach an already-uploaded+confirmed file (module 'expenseDocument') to this expense
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 * /api/expenses/{id}/documents/{documentId}:
 *   delete:
 *     summary: Remove a document from this expense
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/documents', requireAuth, requirePermission('expenses', 'write'), attachDocument);
router.delete('/:id/documents/:documentId', requireAuth, requirePermission('expenses', 'update'), removeDocument);

/**
 * @swagger
 * /api/expenses/{id}/comments:
 *   post:
 *     summary: Add a comment
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 * /api/expenses/{id}/comments/{commentId}:
 *   delete:
 *     summary: Delete own comment
 *     tags: [Expenses]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/comments', requireAuth, requireAnyPermission(['expenses', 'read'], ['expenseAll', 'read'], ['expenseApprovals', 'read']), addComment);
router.delete('/:id/comments/:commentId', requireAuth, requireAnyPermission(['expenses', 'read'], ['expenseAll', 'read'], ['expenseApprovals', 'read']), deleteComment);

export default router;