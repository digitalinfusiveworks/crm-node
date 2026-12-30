import { Request, Response } from 'express';
import SalaryComponent, { COMPONENT_CATEGORIES, CALCULATION_METHODS, STATUTORY_TYPES } from '../models/SalaryComponent';
import { currentActor, isOwnerOrAdmin, resolveActorName, writePayrollAudit } from '../services/payrollHelpers';

// ─── List ────────────────────────────────────────────────────────────────
export async function listSalaryComponents(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { category, includeInactive } = req.query;
    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (category) filter.category = category;
    if (!includeInactive) filter.isActive = true;
    const components = await SalaryComponent.find(filter).sort({ category: 1, sortOrder: 1, name: 1 }).lean();
    res.json({ components });
  } catch (err: any) {
    console.error('[salaryComponents/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getSalaryComponent(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const component = await SalaryComponent.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).lean();
    if (!component) { res.status(404).json({ message: 'Component not found' }); return; }
    res.json({ component });
  } catch (err: any) {
    console.error('[salaryComponents/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

function validateComponentBody(body: any): string | null {
  const { name, code, category, calculationMethod } = body;
  if (!name || !String(name).trim()) return 'name is required';
  if (!code || !/^[A-Za-z0-9_]{2,30}$/.test(String(code))) return 'code is required and must be alphanumeric/underscore, 2-30 chars';
  if (!COMPONENT_CATEGORIES.includes(category)) return `category must be one of ${COMPONENT_CATEGORIES.join(', ')}`;
  if (!CALCULATION_METHODS.includes(calculationMethod)) return `calculationMethod must be one of ${CALCULATION_METHODS.join(', ')}`;
  if (calculationMethod === 'fixed' && (body.fixedAmount === undefined || Number(body.fixedAmount) < 0)) {
    return 'fixedAmount is required and must be >= 0 for calculationMethod "fixed"';
  }
  if ((calculationMethod === 'percentage' || calculationMethod === 'statutory_percentage') &&
      (body.percentageValue === undefined || Number(body.percentageValue) < 0)) {
    return 'percentageValue is required and must be >= 0 for a percentage-based calculation method';
  }
  if (calculationMethod === 'balancing' && category !== 'earning') {
    return 'A balancing component must be an earning';
  }
  if (calculationMethod === 'formula' && !body.formulaExpression) {
    return 'formulaExpression is required for calculationMethod "formula"';
  }
  if (body.statutoryType && !STATUTORY_TYPES.includes(body.statutoryType)) {
    return `statutoryType must be one of ${STATUTORY_TYPES.join(', ')}`;
  }
  return null;
}

// ─── Create ──────────────────────────────────────────────────────────────
export async function createSalaryComponent(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;

    const validationError = validateComponentBody(req.body);
    if (validationError) { res.status(400).json({ message: validationError }); return; }

    const {
      name, code, category, calculationMethod, fixedAmount, percentageValue, percentageOfComponentId,
      formulaExpression, statutoryType, statutoryWageCeiling, employerRatePercent,
      isTaxable, isProRata, displayOnPayslip, effectiveDate, accountingCode, sortOrder,
    } = req.body;

    const actor = currentActor(req);
    const component = await SalaryComponent.create({
      workspaceId,
      name: String(name).trim(),
      code: String(code).trim().toUpperCase(),
      category, calculationMethod,
      fixedAmount: fixedAmount ?? null,
      percentageValue: percentageValue ?? null,
      percentageOfComponentId: percentageOfComponentId || null,
      formulaExpression: formulaExpression || null,
      statutoryType: statutoryType || 'NONE',
      statutoryWageCeiling: statutoryWageCeiling ?? null,
      employerRatePercent: employerRatePercent ?? null,
      isTaxable: isTaxable !== false,
      isProRata: isProRata !== false,
      displayOnPayslip: displayOnPayslip !== false,
      effectiveDate: effectiveDate ? new Date(effectiveDate) : new Date(),
      accountingCode,
      sortOrder: sortOrder ?? 0,
      createdBy: actor.id,
      createdByModel: actor.model,
    });

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({
      workspaceId, entityType: 'SalaryComponent', entityId: component._id, action: 'CREATE',
      after: component.toObject(), actorId: actor.id, actorModel: actor.model, actorName,
    });

    res.status(201).json({ message: 'Salary component created', component });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A component with this code already exists' }); return; }
    console.error('[salaryComponents/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Update ──────────────────────────────────────────────────────────────
// Editing an already-active component is allowed (spec doesn't require
// versioning at the component level, only at the structure/salary level —
// §12.2 lists "Salary structures" and "Salary assignments" as the things
// that must be effective-dated, not the component library itself). Changing
// a component's math only affects FUTURE payroll runs — past runs already
// hold their own frozen amount snapshots on PayrollEmployee/Payslip.
export async function updateSalaryComponent(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const component = await SalaryComponent.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!component) { res.status(404).json({ message: 'Component not found' }); return; }

    const before = component.toObject();

    const merged = { ...before, ...req.body };
    const validationError = validateComponentBody(merged);
    if (validationError) { res.status(400).json({ message: validationError }); return; }

    const fields = [
      'name', 'category', 'calculationMethod', 'fixedAmount', 'percentageValue', 'percentageOfComponentId',
      'formulaExpression', 'statutoryType', 'statutoryWageCeiling', 'employerRatePercent',
      'isTaxable', 'isProRata', 'isActive', 'displayOnPayslip', 'accountingCode', 'sortOrder',
    ];
    for (const f of fields) if (req.body[f] !== undefined) (component as any)[f] = req.body[f];
    if (req.body.code) component.code = String(req.body.code).trim().toUpperCase();
    if (req.body.effectiveDate) component.effectiveDate = new Date(req.body.effectiveDate);

    await component.save();

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({
      workspaceId, entityType: 'SalaryComponent', entityId: component._id, action: 'UPDATE',
      before, after: component.toObject(), actorId: actor.id, actorModel: actor.model, actorName,
    });

    res.json({ message: 'Salary component updated', component });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A component with this code already exists' }); return; }
    console.error('[salaryComponents/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Deactivate / soft delete ───────────────────────────────────────────
export async function deleteSalaryComponent(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const component = await SalaryComponent.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: false },
      { $set: { isDeleted: true, isActive: false } },
      { returnDocument: 'after' }
    );
    if (!component) { res.status(404).json({ message: 'Component not found' }); return; }
    res.json({ message: 'Salary component deleted' });
  } catch (err: any) {
    console.error('[salaryComponents/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
