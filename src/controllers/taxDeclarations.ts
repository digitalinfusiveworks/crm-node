import { Request, Response } from 'express';
import TeamMember from '../models/TeamMember';
import TaxDeclaration from '../models/TaxDeclaration';
import { isOwnerOrAdmin, currentActor } from '../services/payrollHelpers';

/** A non-negative money amount, or undefined if absent/invalid. */
const money = (v: any): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e10 ? Math.round(n * 100) / 100 : undefined;
};

/** Resolves the calling user's own TeamMember id, or null for an owner (no employee record). */
function selfEmployeeId(req: Request): string | null {
  return (req as any).accountType === 'member' ? String((req as any).userId) : null;
}

// ─── Admin: list declarations across the workspace ──────────────────────
export async function listTaxDeclarations(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { financialYear, employeeId } = req.query;
    const filter: Record<string, any> = { workspaceId };
    if (financialYear) filter.financialYear = financialYear;
    if (employeeId) filter.employeeId = employeeId;
    const declarations = await TaxDeclaration.find(filter).populate('employeeId', 'name employeeCode').sort({ financialYear: -1 }).lean();
    res.json({ declarations });
  } catch (err: any) {
    console.error('[taxDeclarations/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Employee self-service: get/create/update own declaration ───────────
export async function getMyTaxDeclaration(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const self = selfEmployeeId(req);
    if (!self) { res.json({ declaration: null }); return; }
    const { financialYear } = req.query;
    if (!financialYear) { res.status(400).json({ message: 'financialYear is required' }); return; }
    const declaration = await TaxDeclaration.findOne({ workspaceId, employeeId: self, financialYear: String(financialYear) }).lean();
    res.json({ declaration });
  } catch (err: any) {
    console.error('[taxDeclarations/getMine]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function upsertMyTaxDeclaration(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const self = selfEmployeeId(req);
    if (!self) { res.status(403).json({ message: 'Only an employee can submit a tax declaration' }); return; }
    const { financialYear, regime, otherIncomeDeclared, previousEmployerIncome, previousEmployerTds, declaredDeductions } = req.body;
    if (!financialYear) { res.status(400).json({ message: 'financialYear is required' }); return; }

    const existing = await TaxDeclaration.findOne({ workspaceId, employeeId: self, financialYear });
    if (existing && existing.status === 'locked') { res.status(409).json({ message: 'This declaration is locked and can no longer be edited for this financial year' }); return; }

    const actor = currentActor(req);
    const update = {
      regime: regime === 'old' ? 'old' : 'new',
      otherIncomeDeclared: otherIncomeDeclared || 0,
      previousEmployerIncome: money(previousEmployerIncome) ?? 0,
      previousEmployerTds: money(previousEmployerTds) ?? 0,
      declaredDeductions: Array.isArray(declaredDeductions) ? declaredDeductions : [],
      status: 'submitted',
      submittedAt: new Date(),
    };

    const declaration = await TaxDeclaration.findOneAndUpdate(
      { workspaceId, employeeId: self, financialYear },
      { $set: update, $setOnInsert: { workspaceId, employeeId: self, financialYear, createdBy: actor.id, createdByModel: actor.model } },
      { returnDocument: 'after', upsert: true }
    );

    res.json({ message: 'Tax declaration saved', declaration });
  } catch (err: any) {
    console.error('[taxDeclarations/upsertMine]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: create/update a declaration on an employee's behalf ─────────
export async function upsertEmployeeTaxDeclaration(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;
    const { financialYear, regime, otherIncomeDeclared, previousEmployerIncome, previousEmployerTds, openingGross, openingTds, declaredDeductions, status } = req.body;
    if (!financialYear) { res.status(400).json({ message: 'financialYear is required' }); return; }

    const employee = await TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: false });
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }

    const actor = currentActor(req);
    const update: Record<string, any> = {};
    if (regime !== undefined) update.regime = regime === 'old' ? 'old' : 'new';
    if (otherIncomeDeclared !== undefined) update.otherIncomeDeclared = otherIncomeDeclared;
    if (previousEmployerIncome !== undefined) update.previousEmployerIncome = money(previousEmployerIncome) ?? 0;
    if (previousEmployerTds !== undefined) update.previousEmployerTds = money(previousEmployerTds) ?? 0;
    // Opening balances: pay and TDS already processed by THIS employer earlier in the FY, before payroll started here.
    // Admin-only — they feed the TDS projection so a mid-year start doesn't under-deduct tax.
    if (openingGross !== undefined) update.openingGross = money(openingGross) ?? 0;
    if (openingTds !== undefined) update.openingTds = money(openingTds) ?? 0;
    if (Array.isArray(declaredDeductions)) update.declaredDeductions = declaredDeductions;
    if (status && ['draft', 'submitted', 'locked'].includes(status)) update.status = status;

    const declaration = await TaxDeclaration.findOneAndUpdate(
      { workspaceId, employeeId, financialYear },
      { $set: update, $setOnInsert: { workspaceId, employeeId, financialYear, createdBy: actor.id, createdByModel: actor.model } },
      { returnDocument: 'after', upsert: true }
    );

    res.json({ message: 'Tax declaration saved', declaration });
  } catch (err: any) {
    console.error('[taxDeclarations/upsertForEmployee]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
