import { Request, Response } from 'express';
import ExpensePolicy, { EXPENSE_PAYMENT_MODES } from '../models/ExpensePolicy';
import ExpenseCategory from '../models/ExpenseCategory';

async function validateCategoryIds(workspaceId: any, ids: string[] = []): Promise<boolean> {
  if (!ids.length) return true;
  const count = await ExpenseCategory.countDocuments({ _id: { $in: ids }, workspaceId, isDeleted: false });
  return count === ids.length;
}

function validatePaymentModes(modes: string[] = []): boolean {
  return modes.every((m) => (EXPENSE_PAYMENT_MODES as readonly string[]).includes(m));
}

export async function createPolicy(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const {
      name, description, isActive, categoryIds, departmentIds,
      maxAmount, dailyLimit, categoryLimits, receiptRequiredAboveAmount,
      approvalRequiredAboveAmount, advanceRequiredAboveAmount,
      restrictedCategoryIds, allowedPaymentModes, reimbursementEligible,
    } = req.body;

    if (!name || !String(name).trim()) {
      res.status(400).json({ message: 'name is required' });
      return;
    }
    if (!(await validateCategoryIds(workspaceId, categoryIds))) {
      res.status(400).json({ message: 'One or more categoryIds are invalid' });
      return;
    }
    if (!(await validateCategoryIds(workspaceId, restrictedCategoryIds))) {
      res.status(400).json({ message: 'One or more restrictedCategoryIds are invalid' });
      return;
    }
    if (allowedPaymentModes && !validatePaymentModes(allowedPaymentModes)) {
      res.status(400).json({ message: `allowedPaymentModes must be a subset of: ${EXPENSE_PAYMENT_MODES.join(', ')}` });
      return;
    }

    const policy = await ExpensePolicy.create({
      workspaceId, name: String(name).trim(), description,
      isActive: isActive != null ? !!isActive : true,
      categoryIds: categoryIds || [], departmentIds: departmentIds || [],
      maxAmount: maxAmount ?? null, dailyLimit: dailyLimit ?? null,
      categoryLimits: categoryLimits || [],
      receiptRequiredAboveAmount: receiptRequiredAboveAmount ?? null,
      approvalRequiredAboveAmount: approvalRequiredAboveAmount ?? null,
      advanceRequiredAboveAmount: advanceRequiredAboveAmount ?? null,
      restrictedCategoryIds: restrictedCategoryIds || [],
      allowedPaymentModes: allowedPaymentModes || [],
      reimbursementEligible: reimbursementEligible != null ? !!reimbursementEligible : true,
    });

    res.status(201).json({ message: 'Policy created', policy });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ message: 'A policy with this name already exists' });
      return;
    }
    console.error('[expensePolicies/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function listPolicies(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { includeInactive } = req.query;
    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (!includeInactive) filter.isActive = true;

    const policies = await ExpensePolicy.find(filter)
      .populate('categoryIds', 'name')
      .populate('restrictedCategoryIds', 'name')
      .populate('departmentIds', 'name')
      .populate('categoryLimits.categoryId', 'name')
      .sort({ name: 1 })
      .lean();

    res.json({ total: policies.length, policies });
  } catch (err) {
    console.error('[expensePolicies/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getPolicy(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const policy = await ExpensePolicy.findOne({ _id: req.params.id, workspaceId, isDeleted: false })
      .populate('categoryIds', 'name')
      .populate('restrictedCategoryIds', 'name')
      .populate('departmentIds', 'name')
      .lean();
    if (!policy) { res.status(404).json({ message: 'Policy not found' }); return; }
    res.json({ policy });
  } catch (err) {
    console.error('[expensePolicies/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updatePolicy(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const policy = await ExpensePolicy.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!policy) { res.status(404).json({ message: 'Policy not found' }); return; }

    const {
      name, description, isActive, categoryIds, departmentIds,
      maxAmount, dailyLimit, categoryLimits, receiptRequiredAboveAmount,
      approvalRequiredAboveAmount, advanceRequiredAboveAmount,
      restrictedCategoryIds, allowedPaymentModes, reimbursementEligible,
    } = req.body;

    if (categoryIds && !(await validateCategoryIds(workspaceId, categoryIds))) {
      res.status(400).json({ message: 'One or more categoryIds are invalid' });
      return;
    }
    if (restrictedCategoryIds && !(await validateCategoryIds(workspaceId, restrictedCategoryIds))) {
      res.status(400).json({ message: 'One or more restrictedCategoryIds are invalid' });
      return;
    }
    if (allowedPaymentModes && !validatePaymentModes(allowedPaymentModes)) {
      res.status(400).json({ message: `allowedPaymentModes must be a subset of: ${EXPENSE_PAYMENT_MODES.join(', ')}` });
      return;
    }

    if (name != null && String(name).trim()) policy.name = String(name).trim();
    if (description != null) policy.description = description;
    if (isActive != null) policy.isActive = !!isActive;
    if (categoryIds != null) policy.categoryIds = categoryIds;
    if (departmentIds != null) policy.departmentIds = departmentIds;
    if (maxAmount !== undefined) policy.maxAmount = maxAmount;
    if (dailyLimit !== undefined) policy.dailyLimit = dailyLimit;
    if (categoryLimits != null) policy.categoryLimits = categoryLimits;
    if (receiptRequiredAboveAmount !== undefined) policy.receiptRequiredAboveAmount = receiptRequiredAboveAmount;
    if (approvalRequiredAboveAmount !== undefined) policy.approvalRequiredAboveAmount = approvalRequiredAboveAmount;
    if (advanceRequiredAboveAmount !== undefined) policy.advanceRequiredAboveAmount = advanceRequiredAboveAmount;
    if (restrictedCategoryIds != null) policy.restrictedCategoryIds = restrictedCategoryIds;
    if (allowedPaymentModes != null) policy.allowedPaymentModes = allowedPaymentModes;
    if (reimbursementEligible != null) policy.reimbursementEligible = !!reimbursementEligible;

    await policy.save();
    res.json({ message: 'Policy updated', policy });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ message: 'A policy with this name already exists' });
      return;
    }
    console.error('[expensePolicies/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function deletePolicy(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const policy = await ExpensePolicy.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: false },
      { $set: { isDeleted: true, deletedAt: new Date(), isActive: false } },
      { returnDocument: 'after' }
    );
    if (!policy) { res.status(404).json({ message: 'Policy not found' }); return; }
    res.json({ message: 'Policy deleted' });
  } catch (err) {
    console.error('[expensePolicies/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
