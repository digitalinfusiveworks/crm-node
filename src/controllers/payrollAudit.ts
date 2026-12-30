import { Request, Response } from 'express';
import PayrollAuditLog, { PAYROLL_AUDIT_ENTITY_TYPES } from '../models/PayrollAuditLog';
import { isOwnerOrAdmin } from '../services/payrollHelpers';

/**
 * Read-side of the Payroll audit trail (spec §22 / §13.9). Every payroll
 * controller already writes here via `writePayrollAudit`; this is simply the
 * first place any of it is exposed for reading — an admin-only search over
 * an otherwise write-only collection.
 */
export async function listPayrollAuditLogs(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { entityType, entityId, action, from, to } = req.query;

    const filter: Record<string, any> = { workspaceId };
    if (entityType && PAYROLL_AUDIT_ENTITY_TYPES.includes(String(entityType) as any)) filter.entityType = String(entityType);
    if (entityId) filter.entityId = String(entityId);
    if (action) filter.action = String(action);
    if (from || to) {
      filter.at = {};
      if (from) filter.at.$gte = new Date(String(from));
      if (to) filter.at.$lte = new Date(String(to));
    }

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

    const [logs, total] = await Promise.all([
      PayrollAuditLog.find(filter).sort({ at: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PayrollAuditLog.countDocuments(filter),
    ]);

    res.json({ logs, total, page, limit, entityTypes: PAYROLL_AUDIT_ENTITY_TYPES });
  } catch (err: any) {
    console.error('[payrollAudit/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
