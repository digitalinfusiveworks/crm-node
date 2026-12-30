import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  createPayrollRun, listPayrollRuns, getPayrollRun, listPayrollRunEmployees,
  calculatePayrollRun, validatePayrollRun, submitPayrollRunForReview,
  approvePayrollRun, rejectPayrollRun, lockPayrollRun, unlockPayrollRun, publishPayrollRun,
  listPayrollRunExceptions, getPayrollRunComparison,
  createPayrollAdjustment, listPayrollAdjustments,
  createOffCyclePayrollRun, createFullAndFinalPayrollRun,
  getPayrollRunPreflight, updatePayrollRunInputs, updatePayrollRunExclusions, acknowledgePayrollException,
  reopenPayrollRun, markPayrollRunPaid, deletePayrollRun, cancelPayrollAdjustment,
} from '../controllers/payrollRuns';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Payroll Runs
 *   description: >
 *     Payroll processing executions — the full lifecycle from DRAFT through
 *     CALCULATED, UNDER_REVIEW, APPROVED, LOCKED to PUBLISHED. See PAYROLL_MODULE.md.
 */

/**
 * @swagger
 * /api/payroll/runs:
 *   get:
 *     summary: List payroll runs
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 *   post:
 *     summary: Create a payroll run (DRAFT)
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/', requireAuth, listPayrollRuns);
router.post('/', requireAuth, createPayrollRun);

/**
 * @swagger
 * /api/payroll/runs/off-cycle:
 *   post:
 *     summary: Create a dedicated off-cycle payroll run for an explicit employee subset (Phase 7, spec §7)
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 * /api/payroll/runs/full-and-final:
 *   post:
 *     summary: Create a Full & Final exit settlement run for one employee (Phase 7, spec §7) — leave encashment and full loan recovery are computed on calculate()
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/off-cycle', requireAuth, createOffCyclePayrollRun);
router.post('/full-and-final', requireAuth, createFullAndFinalPayrollRun);

/**
 * @swagger
 * /api/payroll/runs/{id}:
 *   get:
 *     summary: Get a payroll run
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id', requireAuth, getPayrollRun);
router.get('/:id/employees', requireAuth, listPayrollRunEmployees);

/**
 * @swagger
 * /api/payroll/runs/{id}/preflight:
 *   get:
 *     summary: Readiness check before calculating — who is in the run, who has no salary/bank, tax-slab warnings
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 * /api/payroll/runs/{id}/inputs:
 *   put:
 *     summary: Save overtime / bonus / arrears per employee on a Draft or Calculated run (kept across recalculation)
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 * /api/payroll/runs/{id}/exclusions:
 *   put:
 *     summary: Leave employees out of THIS run (e.g. salary on hold)
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id/preflight', requireAuth, getPayrollRunPreflight);
router.put('/:id/inputs', requireAuth, updatePayrollRunInputs);
router.put('/:id/exclusions', requireAuth, updatePayrollRunExclusions);
router.patch('/:id/employees/:rowId/exceptions/:code/acknowledge', requireAuth, acknowledgePayrollException);
router.delete('/:id', requireAuth, deletePayrollRun);

/**
 * @swagger
 * /api/payroll/runs/{id}/calculate:
 *   post:
 *     summary: Run/re-run the calculation engine for this payroll run (idempotent — fully replaces prior results)
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/calculate', requireAuth, calculatePayrollRun);
router.post('/:id/validate', requireAuth, validatePayrollRun);
router.post('/:id/submit-review', requireAuth, submitPayrollRunForReview);

/**
 * @swagger
 * /api/payroll/runs/{id}/approve:
 *   post:
 *     summary: Approve a payroll run under review (maker-checker — preparer cannot approve their own run)
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/approve', requireAuth, approvePayrollRun);
router.post('/:id/reject', requireAuth, rejectPayrollRun);

/**
 * @swagger
 * /api/payroll/runs/{id}/lock:
 *   post:
 *     summary: Lock an approved payroll run — recovers loan EMIs and generates payslips
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/lock', requireAuth, lockPayrollRun);
router.post('/:id/unlock', requireAuth, unlockPayrollRun);
router.post('/:id/reopen', requireAuth, reopenPayrollRun);
router.post('/:id/mark-paid', requireAuth, markPayrollRunPaid);
router.post('/:id/publish', requireAuth, publishPayrollRun);

router.get('/:id/exceptions', requireAuth, listPayrollRunExceptions);
router.get('/:id/comparison', requireAuth, getPayrollRunComparison);

/**
 * @swagger
 * /api/payroll/runs/{id}/adjustments:
 *   get:
 *     summary: List adjustments recorded against this run
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 *   post:
 *     summary: Record a post-lock adjustment (applied on the next payroll run)
 *     tags: [Payroll Runs]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id/adjustments', requireAuth, listPayrollAdjustments);
router.post('/:id/adjustments', requireAuth, createPayrollAdjustment);
router.post('/:id/adjustments/:adjustmentId/cancel', requireAuth, cancelPayrollAdjustment);

export default router;
