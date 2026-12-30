import { Router } from 'express';
import { requireSuperAdmin } from '../middleware/auth';
import { requireAdminAccess } from '../middleware/adminAccess';
import { rateLimit, emailKey } from '../middleware/rateLimit';
import { superAdminLogin, getSuperAdminMe, listWorkspaces, getWorkspace, suggestWorkspaces, suspendWorkspaces, restoreWorkspaces } from '../controllers/superadmin';

const router = Router();

// The platform owner's login is the highest-value target in the system.
const superAdminIpLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, skipSuccessful: true, message: 'Too many login attempts. Try again in a few minutes.' });
const superAdminAccountLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, skipSuccessful: true, key: emailKey('superadmin-login'), message: 'Too many failed logins. Try again in a few minutes.' });

/**
 * @swagger
 * /api/superadmin/login:
 *   post:
 *     summary: Super admin login
 *     description: Login for the platform-level SaaS owner/support staff. Not a customer/workspace account.
 *     tags: [SuperAdmin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:    { type: string, format: email }
 *               password: { type: string, format: password }
 *     responses:
 *       200:
 *         description: Login successful
 *       401:
 *         description: Invalid credentials
 */
router.post('/login', superAdminIpLimiter, superAdminAccountLimiter, superAdminLogin);

/**
 * @swagger
 * /api/superadmin/me:
 *   get:
 *     summary: Get current super admin profile
 *     tags: [SuperAdmin]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Super admin profile
 */
router.get('/me', requireAdminAccess, getSuperAdminMe);



/**
 * @swagger
 * /api/superadmin/workspaces:
 *   get:
 *     summary: List every workspace (owner) on the platform
 *     tags: [SuperAdmin]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer }
 *       - in: query
 *         name: limit
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: List of workspaces with team member counts
 */
router.get('/workspaces', requireSuperAdmin, listWorkspaces);
router.get('/workspaces/suggest', requireSuperAdmin, suggestWorkspaces);
router.post('/workspaces/suspend', requireSuperAdmin, suspendWorkspaces);
router.post('/workspaces/restore', requireSuperAdmin, restoreWorkspaces);

/**
 * @swagger
 * /api/superadmin/workspaces/{id}:
 *   get:
 *     summary: Get one workspace's owner + team members
 *     tags: [SuperAdmin]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Workspace detail
 *       404:
 *         description: Workspace not found
 */
router.get('/workspaces/:id', requireSuperAdmin, getWorkspace);

export default router;
