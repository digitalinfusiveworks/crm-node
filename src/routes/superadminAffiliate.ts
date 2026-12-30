import { Router } from 'express';
import { requireSuperAdmin } from '../middleware/auth';
import { requireAdminPermission } from '../middleware/adminAccess';
import { affiliateAdminProxy, affiliatePermissionFor } from '../services/affiliateAdminBridge';

// /api/superadmin/affiliate/* — super-admin only. See services/affiliateAdminBridge.ts.
const router = Router();
// Listed endpoints need the matching staff permission; everything else (fraud, audit log…) is super-admin only.
router.use((req, res, next) => {
  const path = req.path.replace(/\/+$/, '') || '/';
  const need = affiliatePermissionFor(req.method, path);
  if (!need) { requireSuperAdmin(req, res, next); return; }
  requireAdminPermission(need.module, need.action)(req, res, next);
});
router.all(/.*/, affiliateAdminProxy);

export default router;
