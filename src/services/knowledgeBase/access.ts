import { Request, Response, NextFunction } from 'express';
import { requireAdminPermission, getAdminStaff } from '../../middleware/adminAccess';
import SuperAdmin from '../../models/SuperAdmin';

const guard = requireAdminPermission('knowledgeBase', 'read');

export function requireKnowledgeBaseStaff(req: Request, res: Response, next: NextFunction) {
  guard(req, res, () => {
    if (getAdminStaff(req)) { next(); return; }
    const id = (req as Request & { userId?: string }).userId;
    if (!id || !/^[a-f0-9]{24}$/i.test(id)) { res.status(401).json({ message: 'Platform session expired.' }); return; }
    SuperAdmin.exists({ _id: id, isActive: true }).then((admin) => {
      if (!admin) { res.status(401).json({ message: 'Platform session expired.' }); return; }
      next();
    }).catch(next);
  });
}
