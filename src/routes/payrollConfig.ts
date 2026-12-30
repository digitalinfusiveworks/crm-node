import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  getConfiguration, updateConfiguration,
  listPayrollGroups, createPayrollGroup, updatePayrollGroup, deletePayrollGroup,
  listPayrollPeriods, createPayrollPeriod, updatePayrollPeriodStatus,
} from '../controllers/payrollConfig';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Payroll Configuration
 *   description: Workspace payroll configuration, payroll groups, and the payroll calendar (periods). See PAYROLL_MODULE.md.
 */

/**
 * @swagger
 * /api/payroll/configuration:
 *   get:
 *     summary: Get the workspace's payroll configuration (auto-created on first read)
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 *   put:
 *     summary: Update payroll configuration (owner/Admin only, audited)
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/configuration', requireAuth, getConfiguration);
router.put('/configuration', requireAuth, updateConfiguration);

/**
 * @swagger
 * /api/payroll/groups:
 *   get:
 *     summary: List payroll groups
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 *   post:
 *     summary: Create a payroll group
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/groups', requireAuth, listPayrollGroups);
router.post('/groups', requireAuth, createPayrollGroup);

/**
 * @swagger
 * /api/payroll/groups/{id}:
 *   put:
 *     summary: Update a payroll group
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 *   delete:
 *     summary: Soft-delete a payroll group
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 */
router.put('/groups/:id', requireAuth, updatePayrollGroup);
router.delete('/groups/:id', requireAuth, deletePayrollGroup);

/**
 * @swagger
 * /api/payroll/calendars:
 *   get:
 *     summary: List payroll periods (the payroll calendar)
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 *   post:
 *     summary: Create a payroll period
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/calendars', requireAuth, listPayrollPeriods);
router.post('/calendars', requireAuth, createPayrollPeriod);

/**
 * @swagger
 * /api/payroll/calendars/{id}/status:
 *   patch:
 *     summary: Update a payroll period's status
 *     tags: [Payroll Configuration]
 *     security: [{ BearerAuth: [] }]
 */
router.patch('/calendars/:id/status', requireAuth, updatePayrollPeriodStatus);

export default router;
