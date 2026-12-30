import { Request, Response } from 'express';
import { runReport, getPayrollAnalytics, REPORT_TYPES } from '../services/reportsService';
import { isOwnerOrAdmin } from '../services/payrollHelpers';

export async function listReportTypes(req: Request, res: Response): Promise<void> {
  res.json({ reportTypes: REPORT_TYPES });
}

export async function getReport(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { reportType } = req.params;
    if (!REPORT_TYPES.includes(reportType as any)) { res.status(400).json({ message: `Unknown report type. Must be one of ${REPORT_TYPES.join(', ')}` }); return; }
    const { period, payrollRunId } = req.query;
    const rows = await runReport(reportType as any, { workspaceId, period: period as string, payrollRunId: payrollRunId as string });
    res.json({ reportType, rowCount: Array.isArray(rows) ? rows.length : 0, rows });
  } catch (err: any) {
    console.error('[reports/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** Payroll analytics (Phase 7) — headcount/cost trend across recent regular runs. */
export async function getPayrollAnalyticsHandler(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const limit = Math.min(24, Math.max(1, parseInt(String(req.query.limit || '12'), 10) || 12));
    const trend = await getPayrollAnalytics(workspaceId, limit);
    res.json({ trend });
  } catch (err: any) {
    console.error('[reports/analytics]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
