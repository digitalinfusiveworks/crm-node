import { Router } from 'express';
import { requireSuperAdmin } from '../middleware/auth';
import { requireAdminAccess } from '../middleware/adminAccess';
import { rateLimit } from '../middleware/rateLimit';
import {
  getStaffMeta, listStaff, getStaff, createStaff, updateStaff, resetStaffPassword, deleteStaff, changeOwnPassword,
} from '../controllers/adminStaff';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: AdminStaff
 *   description: Staff and author logins for the platform admin panel, with per-module permissions. Managed by the super admin only.
 */

const passwordLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many attempts. Try again in a few minutes.' });

// A staff member changing their own password (declared before '/:id' so "me" is not read as an id).
router.post('/me/change-password', requireAdminAccess, passwordLimiter, changeOwnPassword);

router.get('/meta', requireSuperAdmin, getStaffMeta);
router.get('/', requireSuperAdmin, listStaff);
router.post('/', requireSuperAdmin, createStaff);
router.get('/:id', requireSuperAdmin, getStaff);
router.put('/:id', requireSuperAdmin, updateStaff);
router.post('/:id/reset-password', requireSuperAdmin, resetStaffPassword);
router.delete('/:id', requireSuperAdmin, deleteStaff);

export default router;
