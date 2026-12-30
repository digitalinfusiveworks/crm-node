import { Request, Response } from 'express';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import PayrollEmployee from '../models/PayrollEmployee';
import TaxDeclaration from '../models/TaxDeclaration';
import TaxSlab from '../models/TaxSlab';
import PayrollConfiguration from '../models/PayrollConfiguration';
import Form16 from '../models/Form16';
import { streamForm16Pdf } from '../utils/form16Pdf';
import { sumMoney } from '../utils/payrollMath';
import { isOwnerOrAdmin, currentActor, resolveActorName, writePayrollAudit } from '../services/payrollHelpers';

function selfEmployeeId(req: Request): string | null {
  return (req as any).accountType === 'member' ? String((req as any).userId) : null;
}

async function computeForm16Data(workspaceId: any, employeeId: string, financialYear: string) {
  const config = await PayrollConfiguration.findOne({ workspaceId }).lean();
  const fyStartMonth = config?.financialYearStartMonth || 4;
  const fyStartYear = Number(financialYear.split('-')[0]);
  const fyStartPeriod = `${fyStartYear}-${String(fyStartMonth).padStart(2, '0')}`;
  const fyEndYear = fyStartYear + 1;
  const fyEndMonth = fyStartMonth === 1 ? 12 : fyStartMonth - 1;
  const fyEndPeriod = `${fyStartMonth === 1 ? fyStartYear : fyEndYear}-${String(fyEndMonth).padStart(2, '0')}`;

  const rows = await PayrollEmployee.find({ workspaceId, employeeId, period: { $gte: fyStartPeriod, $lte: fyEndPeriod } }).select('grossEarnings deductions').lean();
  const grossSalary = sumMoney(rows.map((r) => r.grossEarnings));
  const totalTaxDeducted = sumMoney(rows.flatMap((r) => (r.deductions || []).filter((d: any) => d.code === 'TDS').map((d: any) => d.amount)));

  const declaration = await TaxDeclaration.findOne({ workspaceId, employeeId, financialYear }).lean();
  const regime = declaration?.regime || 'new';
  const slab = await TaxSlab.findOne({ workspaceId, regime, financialYear, isActive: true, isDeleted: false }).lean();
  const standardDeduction = slab?.standardDeduction || 0;
  const totalDeductionsClaimed = regime === 'old' ? sumMoney((declaration?.declaredDeductions || []).map((d: any) => d.declaredAmount)) : 0;
  const taxableIncome = Math.max(0, grossSalary - standardDeduction - totalDeductionsClaimed);

  return { grossSalary, totalExemptions: 0, standardDeduction, totalDeductionsClaimed, taxableIncome, totalTaxDeducted, regime };
}

export async function generateForm16(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;
    const { financialYear } = req.body;
    if (!financialYear) { res.status(400).json({ message: 'financialYear is required' }); return; }

    const admin = await isOwnerOrAdmin(req);
    const self = selfEmployeeId(req);
    if (!admin && (!self || self !== employeeId)) { res.status(403).json({ message: 'You can only generate your own Form 16' }); return; }

    const employee = await TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: false });
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }

    const data = await computeForm16Data(workspaceId, String(employeeId), String(financialYear));
    const actor = currentActor(req);
    const existing = await Form16.findOne({ workspaceId, employeeId, financialYear });
    const form16 = await Form16.findOneAndUpdate(
      { workspaceId, employeeId, financialYear },
      { $set: { ...data, generatedAt: new Date(), version: (existing?.version || 0) + 1 }, $setOnInsert: { workspaceId, employeeId, financialYear, createdBy: actor.id, createdByModel: actor.model } },
      { returnDocument: 'after', upsert: true }
    );

    if (admin) {
      const actorName = await resolveActorName(actor.id, actor.model);
      await writePayrollAudit({ workspaceId, entityType: 'Form16', entityId: form16._id, action: 'GENERATE', actorId: actor.id, actorModel: actor.model, actorName });
    }

    res.json({ message: 'Form 16 generated', form16 });
  } catch (err: any) {
    console.error('[form16/generate]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function listForm16(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const admin = await isOwnerOrAdmin(req);
    const self = selfEmployeeId(req);
    const filter: Record<string, any> = { workspaceId };
    if (!admin) {
      if (!self) { res.json({ records: [] }); return; }
      filter.employeeId = self;
    } else if (req.query.employeeId) {
      filter.employeeId = req.query.employeeId;
    }
    if (req.query.financialYear) filter.financialYear = req.query.financialYear;
    const records = await Form16.find(filter).populate('employeeId', 'name employeeCode').sort({ financialYear: -1 }).lean();
    res.json({ records });
  } catch (err: any) {
    console.error('[form16/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function downloadForm16(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form16 = await Form16.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!form16) { res.status(404).json({ message: 'Form 16 not found' }); return; }

    const admin = await isOwnerOrAdmin(req);
    const self = selfEmployeeId(req);
    if (!admin && (!self || String(form16.employeeId) !== self)) { res.status(403).json({ message: 'You can only download your own Form 16' }); return; }

    const [employee, owner] = await Promise.all([
      TeamMember.findById(form16.employeeId).select('name employeeCode').lean(),
      User.findById(workspaceId).select('name company business').lean(),
    ]);
    const companyName = (owner as any)?.company?.name || (owner as any)?.business?.legalEntity || (owner as any)?.name || 'Company';

    await streamForm16Pdf(res, {
      companyName, employeeName: employee?.name || 'Employee', employeeCode: employee?.employeeCode,
      financialYear: form16.financialYear, grossSalary: form16.grossSalary, standardDeduction: form16.standardDeduction,
      totalDeductionsClaimed: form16.totalDeductionsClaimed, taxableIncome: form16.taxableIncome,
      totalTaxDeducted: form16.totalTaxDeducted, regime: form16.regime, version: form16.version,
    });
  } catch (err: any) {
    console.error('[form16/download]', err);
    if (!res.headersSent) res.status(500).json({ message: 'Server error generating the PDF' });
  }
}
