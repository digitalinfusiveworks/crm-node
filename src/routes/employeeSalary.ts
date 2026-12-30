import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  getEmployeeSalary, listEmployeeSalaries, assignEmployeeSalary,
  createSalaryRevision, listSalaryRevisions, approveSalaryRevision, rejectSalaryRevision, cancelSalaryRevision,
  bulkApproveSalaryRevisions, bulkRejectSalaryRevisions, bulkImportEmployeeSalaries,
} from '../controllers/employeeSalary';

// Mounted at /api (not a fixed prefix) so the paths below match the spec's
// REST contract exactly (spec §13.4): /employees/:employeeId/salary(-revisions)
// live alongside /employee-salaries and /salary-revisions in one router.
const router = Router();

/**
 * @swagger
 * tags:
 *   name: Employee Salary
 *   description: Effective-dated salary assignments and revisions. See PAYROLL_MODULE.md.
 */

/**
 * @swagger
 * /api/employee-salaries:
 *   get:
 *     summary: List every employee's current salary (owner/Admin only)
 *     tags: [Employee Salary]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/employee-salaries', requireAuth, listEmployeeSalaries);

/**
 * @swagger
 * /api/employees/{employeeId}/salary:
 *   get:
 *     summary: Get an employee's current salary + full history
 *     tags: [Employee Salary]
 *     security: [{ BearerAuth: [] }]
 *   post:
 *     summary: Assign (or reassign) an employee's salary
 *     tags: [Employee Salary]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/employees/:employeeId/salary', requireAuth, getEmployeeSalary);
router.post('/employees/:employeeId/salary', requireAuth, assignEmployeeSalary);

/**
 * @swagger
 * /api/employees/{employeeId}/salary-revisions:
 *   post:
 *     summary: Create a salary revision request for this employee
 *     tags: [Employee Salary]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/employees/:employeeId/salary-revisions', requireAuth, createSalaryRevision);

/**
 * @swagger
 * /api/salary-revisions:
 *   get:
 *     summary: List salary revisions across the workspace
 *     tags: [Employee Salary]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/salary-revisions', requireAuth, listSalaryRevisions);

/**
 * @swagger
 * /api/salary-revisions/{id}/approve:
 *   post:
 *     summary: Approve a salary revision (maker-checker — requester cannot approve their own)
 *     tags: [Employee Salary]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/salary-revisions/:id/approve', requireAuth, approveSalaryRevision);
router.post('/salary-revisions/:id/reject', requireAuth, rejectSalaryRevision);
router.post('/salary-revisions/:id/cancel', requireAuth, cancelSalaryRevision);

/**
 * @swagger
 * /api/salary-revisions/bulk-approve:
 *   post:
 *     summary: Approve multiple pending salary revisions in one call (Phase 7 bulk ops)
 *     tags: [Employee Salary]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/salary-revisions/bulk-approve', requireAuth, bulkApproveSalaryRevisions);
router.post('/salary-revisions/bulk-reject', requireAuth, bulkRejectSalaryRevisions);

/**
 * @swagger
 * /api/employee-salaries/bulk-import:
 *   post:
 *     summary: Bulk-assign salaries from a CSV/JSON row set (Phase 7 bulk ops, spec §24)
 *     tags: [Employee Salary]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/employee-salaries/bulk-import', requireAuth, bulkImportEmployeeSalaries);

export default router;
