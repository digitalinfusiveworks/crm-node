import { Request, Response } from 'express';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import Payslip from '../models/Payslip';
import PayrollRun from '../models/PayrollRun';
import PayrollEmployee from '../models/PayrollEmployee';
import { streamPayslipPdf } from '../utils/payslipPdf';
import { currentActor, isOwnerOrAdmin, resolveActorName, writePayrollAudit } from '../services/payrollHelpers';
import { createActivityNotification } from '../services/notificationService';
import PayrollConfiguration from '../models/PayrollConfiguration';
import TaxDeclaration from '../models/TaxDeclaration';
import { loadYtdByEmployee } from '../services/payrollHelpers';
import { buildPayslipDoc, ytdForPayslip } from '../services/payslipBuilder';
import { financialYearFor } from '../services/statutoryCalculationService';

/** Resolves the calling user's own TeamMember id, or null for an owner/superadmin (who has no employee record to have payslips against). */
function selfEmployeeId(req: Request): string | null {
  const accountType = (req as any).accountType;
  return accountType === 'member' ? String((req as any).userId) : null;
}

// ─── Admin list/detail (spec §13.7) ───────────────────────────────────────
export async function listPayslips(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { employeeId, period, status, payrollType, year, month } = req.query;
    const filter: Record<string, any> = { workspaceId };
    if (employeeId) filter.employeeId = employeeId;
    if (period) filter.period = period;
    if (status) filter.status = status;
    if (payrollType) filter.payslipType = payrollType;
    if (year && month) filter.period = `${year}-${String(month).padStart(2, '0')}`;
    else if (year) filter.period = { $regex: `^${year}-` };

    const payslips = await Payslip.find(filter).sort({ period: -1, 'employeeSnapshot.name': 1 }).lean();
    res.json({ payslips });
  } catch (err: any) {
    console.error('[payslips/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getPayslip(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const payslip = await Payslip.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!payslip) { res.status(404).json({ message: 'Payslip not found' }); return; }

    const self = selfEmployeeId(req);
    const admin = await isOwnerOrAdmin(req);
    if (!admin) {
      // Spec §9.3 / §21: "Employee can access only own payslips", and only once published.
      if (!self || String(payslip.employeeId) !== self) { res.status(403).json({ message: 'You can only view your own payslips' }); return; }
      if (payslip.status !== 'PUBLISHED') { res.status(403).json({ message: 'This payslip has not been published yet' }); return; }
    }

    res.json({ payslip });
  } catch (err: any) {
    console.error('[payslips/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Employee self-service portal (spec §9.3) ─────────────────────────────
export async function listMyPayslips(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const self = selfEmployeeId(req);
    if (!self) { res.json({ payslips: [] }); return; } // owner has no employee payroll record in this pass
    const { year, month, payrollType } = req.query;

    const filter: Record<string, any> = { workspaceId, employeeId: self, status: 'PUBLISHED' };
    if (payrollType) filter.payslipType = payrollType;
    if (year && month) filter.period = `${year}-${String(month).padStart(2, '0')}`;
    else if (year) filter.period = { $regex: `^${year}-` };

    const payslips = await Payslip.find(filter).sort({ period: -1 }).select('-earnings -deductions -employerContributions').lean();
    res.json({ payslips });
  } catch (err: any) {
    console.error('[payslips/listMine]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Download (streamed PDF, spec §21 "secure/expiring download") ────────
// There's nothing to expire — this is an authenticated, on-demand render
// from the frozen Payslip snapshot (see models/Payslip.ts header), not a
// stored file with a signed link, so a "download" is just this endpoint
// call itself, always re-checked against the same access rule as getPayslip.
/**
 * The currency a payslip is printed in: the PAYROLL configuration's currency (the one set on Payroll -> Configuration, and the one
 * the amounts were calculated in). The workspace/company currency is only a fallback: it is a different setting (used for CRM,
 * deals and billing) and printing salaries in it - e.g. "AUD" on an Indian payroll - was wrong.
 */
export function payslipCurrency(payrollCurrency?: string | null, workspaceCurrency?: string | null): string {
  return (payrollCurrency && payrollCurrency.trim()) || (workspaceCurrency && workspaceCurrency.trim()) || 'INR';
}

export async function downloadPayslip(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const payslip = await Payslip.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!payslip) { res.status(404).json({ message: 'Payslip not found' }); return; }

    const self = selfEmployeeId(req);
    const admin = await isOwnerOrAdmin(req);
    if (!admin) {
      if (!self || String(payslip.employeeId) !== self) { res.status(403).json({ message: 'You can only download your own payslips' }); return; }
      if (payslip.status !== 'PUBLISHED') { res.status(403).json({ message: 'This payslip has not been published yet' }); return; }
    }

    const [run, owner, payrollConfig] = await Promise.all([
      PayrollRun.findOne({ _id: payslip.payrollRunId, workspaceId }).lean(),
      User.findById(workspaceId).select('name company business currency').lean(),
      PayrollConfiguration.findOne({ workspaceId }).select('currency').lean(),
    ]);
    const companyName = owner?.company?.name || owner?.business?.legalEntity || owner?.name || 'Company';

    await streamPayslipPdf(res, {
      companyName,
      payslipNumber: payslip.payslipNumber,
      period: payslip.period,
      payDate: run?.publishedAt || run?.lockedAt || null,
      employeeName: payslip.employeeSnapshot.name,
      employeeCode: payslip.employeeSnapshot.employeeCode,
      designation: payslip.employeeSnapshot.designation,
      department: payslip.employeeSnapshot.department,
      currency: payslipCurrency(payrollConfig?.currency, owner?.currency),
      attendanceSummary: payslip.attendanceSummary as any,
      earnings: payslip.earnings, deductions: payslip.deductions, employerContributions: payslip.employerContributions,
      grossPay: payslip.grossPay, totalDeductions: payslip.totalDeductions, netPay: payslip.netPay,
      ytd: payslip.ytd,
      version: payslip.version,
      statusNote: payslip.version > 1 ? `This payslip was regenerated (version ${payslip.version}).` : undefined,
    });

    if (admin) {
      const actor = currentActor(req);
      await writePayrollAudit({ workspaceId, entityType: 'Payslip', entityId: payslip._id, action: 'DOWNLOAD', actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    }
  } catch (err: any) {
    console.error('[payslips/download]', err);
    if (!res.headersSent) res.status(500).json({ message: 'Server error generating the PDF' });
  }
}

// ─── Regenerate (spec §9.2 — preserves version, audited) ─────────────────
export async function regeneratePayslip(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const payslip = await Payslip.findOne({ _id: req.params.id, workspaceId });
    if (!payslip) { res.status(404).json({ message: 'Payslip not found' }); return; }

    // Re-pull the (still-frozen) PayrollEmployee row — regeneration re-renders
    // the same underlying numbers (e.g. after a template/field-visibility
    // change), it never recalculates payroll. A genuine pay correction goes
    // through a PayrollAdjustment on the NEXT run instead.
    const row = await PayrollEmployee.findOne({ _id: payslip.payrollEmployeeId, workspaceId }).lean();
    if (!row) { res.status(409).json({ message: 'The underlying payroll calculation for this payslip could no longer be found' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);

    payslip.version += 1;
    payslip.earnings = row.earnings as any;
    payslip.deductions = row.deductions as any;
    payslip.employerContributions = row.employerContributions as any;
    payslip.grossPay = row.grossEarnings;
    payslip.totalDeductions = row.totalDeductions;
    payslip.netPay = row.netPay;
    payslip.generatedAt = new Date();
    payslip.regenerationHistory.push({ version: payslip.version, at: new Date(), byId: actor.id, byModel: actor.model, reason: req.body?.reason });
    await payslip.save();

    await writePayrollAudit({ workspaceId, entityType: 'Payslip', entityId: payslip._id, action: 'REGENERATE', reason: req.body?.reason, actorId: actor.id, actorModel: actor.model, actorName });

    res.json({ message: 'Payslip regenerated', payslip });
  } catch (err: any) {
    console.error('[payslips/regenerate]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Publish / unpublish (single payslip — bulk publish lives on the run) ─
export async function publishPayslip(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const payslip = await Payslip.findOneAndUpdate(
      { _id: req.params.id, workspaceId },
      { $set: { status: 'PUBLISHED', publishedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!payslip) { res.status(404).json({ message: 'Payslip not found' }); return; }

    await createActivityNotification({
      workspaceId: String(workspaceId), baseRecipientIds: [String(payslip.employeeId)],
      event: 'payslip_published', title: 'Payslip available', message: `Your payslip for ${payslip.period} is now available.`,
      link: `/dashboard/payslips/my`,
    });

    res.json({ message: 'Payslip published', payslip });
  } catch (err: any) {
    console.error('[payslips/publish]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function unpublishPayslip(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const payslip = await Payslip.findOneAndUpdate(
      { _id: req.params.id, workspaceId },
      { $set: { status: 'UNPUBLISHED' } },
      { returnDocument: 'after' }
    );
    if (!payslip) { res.status(404).json({ message: 'Payslip not found' }); return; }
    res.json({ message: 'Payslip unpublished', payslip });
  } catch (err: any) {
    console.error('[payslips/unpublish]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Bulk generate (spec §9.2) — generates any payslips missing for a run ──
// Normal flow already auto-generates every payslip at Lock time
// (controllers/payrollRuns.ts lockPayrollRun); this exists for the "one
// employee's row was fixed after the fact / a payslip failed to generate"
// recovery case, so it is intentionally idempotent (skips rows that already
// have a payslip).
export async function bulkGeneratePayslips(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { payrollRunId } = req.body;
    const run = await PayrollRun.findOne({ _id: payrollRunId, workspaceId, isDeleted: false }).lean();
    if (!run) { res.status(404).json({ message: 'Payroll run not found' }); return; }
    if (!['LOCKED', 'PUBLISHED'].includes(run.status)) {
      res.status(409).json({ message: 'Payslips can only be generated for a locked or published payroll run' });
      return;
    }

    const rows: any[] = await PayrollEmployee.find({ workspaceId, payrollRunId }).lean();
    const existing = new Set((await Payslip.find({ payrollEmployeeId: { $in: rows.map((r) => r._id) } }).select('payrollEmployeeId').lean()).map((p: any) => String(p.payrollEmployeeId)));
    const missing = rows.filter((r) => !existing.has(String(r._id)));

    // Same builder and the same real YTD as Lock uses (this used to write a one-row YTD, so the two could disagree).
    const config = await PayrollConfiguration.findOne({ workspaceId }).lean();
    const fyStartMonth = config?.financialYearStartMonth || 4;
    const [py, pm] = run.period.split('-').map(Number);
    const fyStartPeriod = `${pm >= fyStartMonth ? py : py - 1}-${String(fyStartMonth).padStart(2, '0')}`;
    const ids = missing.map((r) => r.employeeId);
    const [infos, ytd, decls] = await Promise.all([
      TeamMember.find({ _id: { $in: ids } }).select('name employeeCode department designation joiningDate').populate('department designation', 'name').lean(),
      loadYtdByEmployee(workspaceId, ids, fyStartPeriod, run.period, run._id),
      TaxDeclaration.find({ workspaceId, employeeId: { $in: ids }, financialYear: financialYearFor(run.period, fyStartMonth) }).select('employeeId openingGross openingTds previousEmployerTds').lean(),
    ]);
    const infoById = new Map((infos as any[]).map((i) => [String(i._id), i]));
    const openingById = new Map((decls as any[]).map((d) => [String(d.employeeId), { gross: d.openingGross || 0, tds: (d.openingTds || 0) + (d.previousEmployerTds || 0) }]));

    const docs = missing.map((row) => buildPayslipDoc({
      run, row, employee: infoById.get(String(row.employeeId)),
      ytd: ytdForPayslip(ytd.byEmployee.get(String(row.employeeId)), row, openingById.get(String(row.employeeId))),
      published: run.status === 'PUBLISHED',
    }));
    if (docs.length) await Payslip.insertMany(docs);
    const created = docs.length;

    res.json({ message: `Generated ${created} payslip(s)`, created });
  } catch (err: any) {
    console.error('[payslips/bulkGenerate]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
