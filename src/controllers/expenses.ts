import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Expense, {
  EXPENSE_TYPES, EXPENSE_STATUSES, EXPENSE_PAYMENT_STATUSES, IExpensePolicyViolation,
} from '../models/Expense';
import { EXPENSE_PAYMENT_MODES } from '../models/ExpensePolicy';
import { currencyFactor, financeDate, FinanceError, financeText, parseMinorAmount } from '../services/finance/ledger';
import ExpenseCategory from '../models/ExpenseCategory';
import ExpenseVendor from '../models/ExpenseVendor';
import ExpensePolicy from '../models/ExpensePolicy';
import FileAsset from '../models/FileAsset';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import Client from '../models/Client';
import Department from '../models/Department';
import { deleteObject, getPresignedDownloadUrl } from '../services/s3Service';
import { grants } from '../utils/permissionKey';

// ─── Helpers ────────────────────────────────────────────────────────────────

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  const accountType = (req as any).accountType;
  return {
    id: (req as any).userId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
  };
}

async function resolveActorName(actorId?: any, actorModel?: string): Promise<string> {
  if (!actorId) return 'Someone';
  if (actorModel === 'TeamMember') {
    const m = await TeamMember.findById(actorId).select('name').lean();
    return m?.name || 'Someone';
  }
  const u = await User.findById(actorId).select('name').lean();
  return u?.name || 'Someone';
}

/**
 * Privacy scoping for who may READ which expense records — deliberately
 * separate from requirePermission('expenses', ...), which only checks
 * "does this user have the expenses module at all", not "whose records".
 * Expenses are personal financial data, not an org-hierarchy record type
 * like Leads/Deals, so this does NOT use the reporting-subtree visibility
 * pattern (utils/recordVisibility.ts) — a Manager does not automatically
 * see their reports' claims just by virtue of managing them. Only:
 *   1. The workspace owner (User) — sees everything.
 *   2. A team member whose Role has accessLevel "Admin" — same standing
 *      as the owner (matches usePermission.js / requireOwnerOrAdminAccess).
 *   2b. For READS only: a member granted Read on "expenseAll" or "expenseApprovals".
 *   3. Any other team member — ONLY expenses where they are the named
 *      claimant (employeeId) or the one who created the record
 *      (createdBy) — e.g. a company expense they personally entered.
 * Applied in listExpenses (folded into $and, same as the categoryId/q
 * clauses) and in getExpense/updateExpense/deleteExpense (folded straight
 * into the findOne filter, so a non-Admin member probing another
 * colleague's expense id gets a plain 404 — the record simply doesn't
 * match their filter — never a 403 that would confirm the id exists).
 */
async function getExpenseAccessFilter(req: Request, workspaceId: any, mode: 'read' | 'write' = 'write'): Promise<Record<string, any>> {
  if ((req as any).accountType !== 'member') return {}; // owner (or superadmin) — unrestricted

  const memberId = (req as any).userId;
  const member = await TeamMember.findById(memberId).populate('role', 'accessLevel').lean();
  const accessLevel = (member?.role as any)?.accessLevel;
  if (accessLevel === 'Admin') return {}; // Admin = same standing as owner

  // Finance permissions: "Expense Overview" / "Expense Approvals" (Read) let a member SEE every claim in the
  // workspace. They never widen who may edit or delete a claim — that stays with the claimant (mode 'write').
  if (mode === 'read' && (grants(member?.permissions, 'expenseAll', 'read') || grants(member?.permissions, 'expenseApprovals', 'read'))) return {};

  return { $or: [{ employeeId: memberId }, { createdBy: memberId }] };
}

/** EXP-2026-000123 — bounded retry against the unique index, same pattern used for vendor codes. */
async function nextExpenseNumber(workspaceId: string): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `EXP-${year}-`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const count = await Expense.countDocuments({ workspaceId, expenseNumber: new RegExp(`^${prefix}`) });
    const number = `${prefix}${String(count + 1 + attempt).padStart(6, '0')}`;
    const exists = await Expense.exists({ workspaceId, expenseNumber: number });
    if (!exists) return number;
  }
  return `${prefix}${Date.now()}`;
}

/** Resolves fresh presigned GET URLs for every document on an expense — the bucket is private, so a stored key alone isn't renderable. */
async function enrichExpense(expense: any) {
  const documents = await Promise.all(
    (expense.documents || []).map(async (d: any) => {
      try {
        return { ...d, url: await getPresignedDownloadUrl({ key: d.key, downloadFileName: d.name }) };
      } catch (err) {
        console.error('[expenses/enrichExpense] document url', err);
        return { ...d, url: null };
      }
    })
  );
  return { ...expense, documents };
}

function computeTax(amount: number, taxApplicable: boolean, taxRatePercent: number) {
  const rate = taxApplicable ? Number(taxRatePercent) || 0 : 0;
  const taxAmount = Math.round((amount * rate) / 100 * 100) / 100;
  const totalAmount = Math.round((amount + taxAmount) * 100) / 100;
  return { taxAmount, totalAmount };
}

/**
 * Runs every active policy scoped to this expense's category/department and
 * returns the merged violation list. Restricted categories and disallowed
 * payment modes are 'blocking' (submission is refused); amount/daily/category
 * limits are 'warning' (recorded on the expense for visibility/audit, per
 * §11 "Policy violations should create warnings or exceptions according to
 * configuration" — configuration here is the severity split itself).
 */
async function evaluatePolicy(opts: {
  workspaceId: any;
  categoryId: any;
  departmentId?: any;
  totalAmount: number;
  paymentMode: string;
  employeeId?: any;
  expenseDate: Date;
  excludeExpenseId?: any;
  hasReceipt: boolean;
}): Promise<IExpensePolicyViolation[]> {
  const { workspaceId, categoryId, departmentId, totalAmount, paymentMode, employeeId, expenseDate, excludeExpenseId, hasReceipt } = opts;

  const policies = await ExpensePolicy.find({
    workspaceId, isDeleted: false, isActive: true,
    $and: [
      { $or: [{ categoryIds: { $size: 0 } }, { categoryIds: categoryId }] },
      { $or: [{ departmentIds: { $size: 0 } }, ...(departmentId ? [{ departmentIds: departmentId }] : [])] },
    ],
  }).lean();

  const violations: IExpensePolicyViolation[] = [];

  for (const policy of policies) {
    const restricted = (policy.restrictedCategoryIds || []).some((id: any) => String(id) === String(categoryId));
    if (restricted) {
      violations.push({
        policyId: policy._id, policyName: policy.name, rule: 'restrictedCategory',
        message: `${policy.name}: this category is restricted and cannot be used`,
        severity: 'blocking',
      } as any);
    }

    if (policy.allowedPaymentModes?.length && !policy.allowedPaymentModes.includes(paymentMode as any)) {
      violations.push({
        policyId: policy._id, policyName: policy.name, rule: 'paymentMode',
        message: `${policy.name}: payment mode ${paymentMode} is not allowed (allowed: ${policy.allowedPaymentModes.join(', ')})`,
        severity: 'blocking',
      } as any);
    }

    if (policy.maxAmount != null && totalAmount > policy.maxAmount) {
      violations.push({
        policyId: policy._id, policyName: policy.name, rule: 'maxAmount',
        message: `${policy.name}: amount ${totalAmount} exceeds the maximum of ${policy.maxAmount} per expense`,
        severity: 'warning',
      } as any);
    }

    const categoryLimit = (policy.categoryLimits || []).find((c: any) => String(c.categoryId) === String(categoryId));
    if (categoryLimit && totalAmount > categoryLimit.maxAmount) {
      violations.push({
        policyId: policy._id, policyName: policy.name, rule: 'categoryLimit',
        message: `${policy.name}: amount ${totalAmount} exceeds the category limit of ${categoryLimit.maxAmount}`,
        severity: 'warning',
      } as any);
    }

    if (policy.receiptRequiredAboveAmount != null && totalAmount > policy.receiptRequiredAboveAmount && !hasReceipt) {
      violations.push({
        policyId: policy._id, policyName: policy.name, rule: 'receiptRequired',
        message: `${policy.name}: a receipt/document is required for expenses above ${policy.receiptRequiredAboveAmount}`,
        severity: 'blocking',
      } as any);
    }

    if (policy.dailyLimit != null && employeeId) {
      const dayStart = new Date(expenseDate); dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(expenseDate); dayEnd.setHours(23, 59, 59, 999);
      const sameDayFilter: Record<string, any> = {
        workspaceId, employeeId, isDeleted: false,
        expenseDate: { $gte: dayStart, $lte: dayEnd },
        status: { $ne: 'REJECTED' },
      };
      if (excludeExpenseId) sameDayFilter._id = { $ne: excludeExpenseId };
      const agg = await Expense.aggregate([
        { $match: sameDayFilter },
        { $group: { _id: null, sum: { $sum: '$totalAmount' } } },
      ]);
      const daySum = (agg[0]?.sum || 0) + totalAmount;
      if (daySum > policy.dailyLimit) {
        violations.push({
          policyId: policy._id, policyName: policy.name, rule: 'dailyLimit',
          message: `${policy.name}: today's total (${daySum}) exceeds the daily limit of ${policy.dailyLimit}`,
          severity: 'warning',
        } as any);
      }
    }
  }

  return violations;
}

async function validateRefs(workspaceId: any, body: any) {
  const errors: string[] = [];

  const category = await ExpenseCategory.findOne({ _id: body.categoryId, workspaceId, isDeleted: false }).lean();
  if (!category) errors.push('categoryId is required and must be a valid category');

  if (body.subCategoryId) {
    const sub = await ExpenseCategory.findOne({ _id: body.subCategoryId, workspaceId, isDeleted: false }).lean();
    if (!sub || String(sub.parentId) !== String(body.categoryId)) errors.push('subCategoryId must belong to the selected category');
  }

  if (body.vendorId) {
    const vendor = await ExpenseVendor.exists({ _id: body.vendorId, workspaceId, isDeleted: false });
    if (!vendor) errors.push('vendorId not found');
  }

  if (body.clientId) {
    const client = await Client.exists({ _id: body.clientId, workspaceId, isDeleted: false });
    if (!client) errors.push('clientId not found');
  }

  if (body.employeeId) {
    // TeamMember has no workspaceId field of its own — invitedBy IS the
    // workspace scope (it's the inviting owner's User._id, same value this
    // request's workspaceId resolves to). Scoping by it here prevents one
    // workspace from filing a claim against another workspace's employee by
    // guessing an ObjectId.
    const employee = await TeamMember.exists({ _id: body.employeeId, invitedBy: workspaceId, isDeleted: false });
    if (!employee) errors.push('employeeId not found');
  }

  if (body.departmentId) {
    const department = await Department.exists({ _id: body.departmentId, workspaceId });
    if (!department) errors.push('departmentId not found');
  }

  if (!EXPENSE_PAYMENT_MODES.includes(body.paymentMode)) {
    errors.push(`paymentMode must be one of: ${EXPENSE_PAYMENT_MODES.join(', ')}`);
  }

  return errors;
}

// ─── CREATE (as DRAFT, or SUBMITTED directly via submitOnCreate) ──────────
export async function createExpense(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const body = req.body;

    const expenseType = body.expenseType;
    if (!EXPENSE_TYPES.includes(expenseType)) {
      res.status(400).json({ message: `expenseType must be one of: ${EXPENSE_TYPES.join(', ')}` });
      return;
    }
    if (!body.description || !String(body.description).trim()) {
      res.status(400).json({ message: 'description is required' });
      return;
    }
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      res.status(400).json({ message: 'amount must be a positive number' });
      return;
    }
    if (!body.expenseDate) {
      res.status(400).json({ message: 'expenseDate is required' });
      return;
    }

    const refErrors = await validateRefs(workspaceId, body);
    if (refErrors.length) { res.status(400).json({ message: refErrors.join('; ') }); return; }

    if (expenseType === 'EMPLOYEE_CLAIM' && !body.employeeId) {
      res.status(400).json({ message: 'employeeId is required for an employee claim' });
      return;
    }

    const { taxAmount, totalAmount } = computeTax(amount, !!body.taxApplicable, body.taxRatePercent);
    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    const vendorDueDate = expenseType === 'COMPANY' && body.vendorId && body.vendorDueDate
      ? financeDate(body.vendorDueDate, 'Vendor due date') : null;
    const expense = await Expense.create({
      workspaceId,
      expenseNumber: await nextExpenseNumber(String(workspaceId)),
      expenseType,
      expenseDate: new Date(body.expenseDate),
      categoryId: body.categoryId,
      subCategoryId: body.subCategoryId || null,
      description: String(body.description).trim(),
      vendorId: body.vendorId || null,
      invoiceNumber: body.invoiceNumber,
      invoiceDate: body.invoiceDate ? new Date(body.invoiceDate) : null,
      vendorDueDate,
      taxApplicable: !!body.taxApplicable,
      taxRatePercent: body.taxApplicable ? Number(body.taxRatePercent) || 0 : 0,
      taxType: body.taxType,
      taxInvoiceRef: body.taxInvoiceRef,
      amount, taxAmount, totalAmount,
      currency: body.currency || 'INR',
      departmentId: body.departmentId || null,
      costCenter: body.costCenter,
      project: body.project,
      clientId: body.clientId || null,
      businessUnit: body.businessUnit,
      paymentMode: body.paymentMode,
      paidBy: expenseType === 'EMPLOYEE_CLAIM' ? 'EMPLOYEE' : 'COMPANY',
      paymentDate: body.paymentDate ? new Date(body.paymentDate) : null,
      paymentReference: body.paymentReference,
      employeeId: expenseType === 'EMPLOYEE_CLAIM' ? body.employeeId : (body.employeeId || null),
      claimAmount: expenseType === 'EMPLOYEE_CLAIM' ? totalAmount : null,
      reimbursementRequired: expenseType === 'EMPLOYEE_CLAIM' ? (body.reimbursementRequired ?? true) : !!body.reimbursementRequired,
      status: 'DRAFT',
      paymentStatus: 'NOT_APPLICABLE',
      tags: Array.isArray(body.tags) ? body.tags : [],
      notes: body.notes,
      createdBy: actor.id,
      createdByModel: actor.model,
      approvalHistory: [],
    });

    // Optional one-step create+submit — the form's "Submit" button uses this
    // instead of a separate create-then-submit round trip.
    if (body.submit) {
      const result = await runSubmit(expense, actor, actorName, now);
      if (result.error) { res.status(400).json({ message: result.error }); return; }
    }

    res.status(201).json({ message: 'Expense created', expense: await enrichExpense(expense.toObject()) });
  } catch (err: any) {
    if (err instanceof FinanceError) { res.status(err.status).json({ message: err.message }); return; }
    if (err?.code === 11000) { res.status(409).json({ message: 'Duplicate expense number — please retry' }); return; }
    console.error('[expenses/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// Shared by createExpense({submit:true}) and submitExpense — runs policy
// validation, blocks on any 'blocking' violation, otherwise transitions the
// expense into the approval workflow.
async function runSubmit(expense: any, actor: { id: any; model: string }, actorName: string, now: Date): Promise<{ error?: string }> {
  if (!['DRAFT', 'REJECTED'].includes(expense.status)) {
    return { error: `Cannot submit an expense in ${expense.status} status` };
  }

  const violations = await evaluatePolicy({
    workspaceId: expense.workspaceId,
    categoryId: expense.categoryId,
    departmentId: expense.departmentId,
    totalAmount: expense.totalAmount,
    paymentMode: expense.paymentMode,
    employeeId: expense.employeeId,
    expenseDate: expense.expenseDate,
    excludeExpenseId: expense._id,
    hasReceipt: (expense.documents || []).length > 0,
  });

  const blocking = violations.filter((v) => v.severity === 'blocking');
  if (blocking.length) {
    expense.policyViolations = violations;
    await expense.save();
    return { error: blocking.map((v) => v.message).join('; ') };
  }

  const wasRejected = expense.status === 'REJECTED';
  expense.policyViolations = violations;
  expense.status = wasRejected ? 'RESUBMITTED' : 'SUBMITTED';
  expense.submittedAt = now;
  expense.approvalHistory.push({
    action: wasRejected ? 'RESUBMITTED' : 'SUBMITTED',
    at: now, actorId: actor.id, actorModel: actor.model, actorName,
  } as any);
  // Enters the review queue immediately — this codebase has no separate
  // "pending policy validation" holding state, matching §12's flow where
  // policy validation gates submission rather than sitting between it and review.
  expense.status = 'UNDER_REVIEW';
  await expense.save();
  return {};
}

// ─── SUBMIT / RESUBMIT ──────────────────────────────────────────────────────
export async function submitExpense(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const result = await runSubmit(expense, actor, actorName, new Date());
    if (result.error) { res.status(400).json({ message: result.error, policyViolations: expense.policyViolations }); return; }

    res.json({ message: 'Expense submitted', expense: await enrichExpense(expense.toObject()) });
  } catch (err) {
    console.error('[expenses/submit]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── LIST (All Expenses / My Expenses / Approvals share this with different filters) ──
export async function listExpenses(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const accountType = (req as any).accountType;
    const userId = (req as any).userId;

    const {
      q, expenseType, status, paymentStatus, categoryId, vendorId, employeeId,
      departmentId, clientId, paymentMode, dateFrom, dateTo, minAmount, maxAmount,
      mine, page, limit, sort,
    } = req.query;

    const filter: Record<string, any> = { workspaceId, isDeleted: false };

    // Privacy scoping — see getExpenseAccessFilter's doc comment. A plain
    // (non-Admin) team member is restricted to their own records no matter
    // what they pass in the query string; only the owner/Admin get an
    // unrestricted view, which is also what the "All Expenses" and
    // "Approvals" screens are gated to on the frontend (OwnerOrAdminRoute).
    const accessFilter = await getExpenseAccessFilter(req, workspaceId, 'read');
    const isRestricted = Object.keys(accessFilter).length > 0;

    // "mine" powers the My Expenses screen — restrict to the caller's own
    // claims. Only meaningful for a team member (an owner has no employeeId).
    if (mine === 'true' && accountType === 'member') {
      filter.employeeId = userId;
    } else if (employeeId && !isRestricted) {
      // Filtering the list by an arbitrary employeeId is an owner/Admin-only
      // capability (used by the Approvals/All Expenses admin screens) — a
      // restricted member can't use this param to browse a colleague's
      // claims; getExpenseAccessFilter below scopes them regardless.
      filter.employeeId = employeeId;
    }

    if (expenseType) {
      if (!EXPENSE_TYPES.includes(expenseType as any)) { res.status(400).json({ message: `expenseType must be one of: ${EXPENSE_TYPES.join(', ')}` }); return; }
      filter.expenseType = expenseType;
    }
    if (status) {
      const statuses = String(status).split(',');
      if (!statuses.every((s) => EXPENSE_STATUSES.includes(s as any))) { res.status(400).json({ message: `status must be one of: ${EXPENSE_STATUSES.join(', ')}` }); return; }
      filter.status = statuses.length > 1 ? { $in: statuses } : statuses[0];
    }
    if (paymentStatus) {
      const statuses = String(paymentStatus).split(',');
      if (!statuses.every((s) => EXPENSE_PAYMENT_STATUSES.includes(s as any))) { res.status(400).json({ message: `paymentStatus must be one of: ${EXPENSE_PAYMENT_STATUSES.join(', ')}` }); return; }
      filter.paymentStatus = statuses.length > 1 ? { $in: statuses } : statuses[0];
    }
    // categoryId and q each need their own OR-clause (category OR
    // subcategory; description OR number OR invoice#) — both landing on a
    // single top-level `$or` would silently turn "category X AND matching
    // text" into "category X OR matching text", widening the result set
    // incorrectly whenever both filters are active. Each gets its own
    // entry inside `$and` instead so they combine correctly.
    const andConditions: Record<string, any>[] = [];
    if (categoryId) andConditions.push({ $or: [{ categoryId }, { subCategoryId: categoryId }] });
    if (vendorId) filter.vendorId = vendorId;
    if (departmentId) filter.departmentId = departmentId;
    if (clientId) filter.clientId = clientId;
    if (paymentMode) filter.paymentMode = paymentMode;
    if (dateFrom || dateTo) {
      filter.expenseDate = {};
      if (dateFrom) filter.expenseDate.$gte = new Date(String(dateFrom));
      if (dateTo) filter.expenseDate.$lte = new Date(String(dateTo));
    }
    if (minAmount || maxAmount) {
      filter.totalAmount = {};
      if (minAmount) filter.totalAmount.$gte = Number(minAmount);
      if (maxAmount) filter.totalAmount.$lte = Number(maxAmount);
    }
    if (q) {
      andConditions.push({
        $or: [
          { description: new RegExp(String(q), 'i') },
          { expenseNumber: new RegExp(String(q), 'i') },
          { invoiceNumber: new RegExp(String(q), 'i') },
        ],
      });
    }
    if (isRestricted) andConditions.push(accessFilter);
    if (andConditions.length) filter.$and = andConditions;

    const sortMap: Record<string, any> = {
      recent: { expenseDate: -1 },
      amountHigh: { totalAmount: -1 },
      amountLow: { totalAmount: 1 },
      oldest: { expenseDate: 1 },
    };
    const sortBy = sortMap[String(sort)] || sortMap.recent;

    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(String(limit || '50'), 10) || 50));

    const [total, expenses] = await Promise.all([
      Expense.countDocuments(filter),
      Expense.find(filter)
        .populate('categoryId', 'name')
        .populate('subCategoryId', 'name')
        .populate('vendorId', 'name vendorCode')
        .populate('employeeId', 'name')
        .populate('departmentId', 'name')
        .populate('clientId', 'companyName')
        .sort(sortBy)
        .skip((pageNum - 1) * pageSize)
        .limit(pageSize)
        .lean(),
    ]);

    // List view intentionally skips the per-document presigned-URL enrichment
    // (§29 "avoid returning unnecessary raw transaction data") — documents
    // are only resolved on the single-expense detail view.
    res.json({ total, page: pageNum, pageSize, expenses });
  } catch (err) {
    console.error('[expenses/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getExpense(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    // Same privacy scoping as listExpenses — a restricted member fetching
    // a colleague's expense id by URL gets the same 404 as a non-existent
    // one, never a 403 that would confirm the record exists.
    const accessFilter = await getExpenseAccessFilter(req, workspaceId, 'read');
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false, ...accessFilter })
      .populate('categoryId', 'name')
      .populate('subCategoryId', 'name')
      .populate('vendorId', 'name vendorCode email phone')
      .populate('employeeId', 'name email')
      .populate('departmentId', 'name')
      .populate('clientId', 'companyName')
      .lean();
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }
    res.json({ expense: await enrichExpense(expense) });
  } catch (err) {
    console.error('[expenses/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── UPDATE (DRAFT or REJECTED only — anything under review is locked) ────
export async function updateExpense(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const accessFilter = await getExpenseAccessFilter(req, workspaceId);
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false, ...accessFilter });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }

    if (!['DRAFT', 'REJECTED'].includes(expense.status)) {
      res.status(409).json({ message: `Cannot edit an expense in ${expense.status} status — only DRAFT or REJECTED expenses can be edited` });
      return;
    }

    const body = req.body;
    if (body.categoryId || body.subCategoryId || body.vendorId || body.clientId || body.employeeId || body.departmentId || body.paymentMode) {
      const refErrors = await validateRefs(workspaceId, { ...expense.toObject(), ...body });
      if (refErrors.length) { res.status(400).json({ message: refErrors.join('; ') }); return; }
    }

    const editable = [
      'expenseDate', 'categoryId', 'subCategoryId', 'description', 'vendorId',
      'invoiceNumber', 'invoiceDate', 'taxApplicable', 'taxRatePercent', 'taxType', 'taxInvoiceRef',
      'currency', 'departmentId', 'costCenter', 'project', 'clientId', 'businessUnit',
      'paymentMode', 'paymentDate', 'paymentReference', 'employeeId', 'reimbursementRequired',
      'tags', 'notes',
    ];
    for (const field of editable) {
      if (body[field] !== undefined) (expense as any)[field] = body[field];
    }
    if (body.amount !== undefined) {
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount <= 0) { res.status(400).json({ message: 'amount must be a positive number' }); return; }
      const { taxAmount, totalAmount } = computeTax(amount, expense.taxApplicable, expense.taxRatePercent);
      expense.amount = amount; expense.taxAmount = taxAmount; expense.totalAmount = totalAmount;
      if (expense.expenseType === 'EMPLOYEE_CLAIM') expense.claimAmount = totalAmount;
    }

    if (body.vendorDueDate !== undefined || !expense.vendorId) {
      expense.vendorDueDate = expense.expenseType === 'COMPANY' && expense.vendorId && body.vendorDueDate
        ? financeDate(body.vendorDueDate, 'Vendor due date') : null;
    }

    await expense.save();
    res.json({ message: 'Expense updated', expense: await enrichExpense(expense.toObject()) });
  } catch (err) {
    if (err instanceof FinanceError) { res.status(err.status).json({ message: err.message }); return; }
    console.error('[expenses/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── APPROVE ────────────────────────────────────────────────────────────────
/**
 * Self-approval guard: the submitter of a claim (either the employee it's
 * for, or — for a company expense — whoever created the record) cannot also
 * be the one who approves or rejects it, even if they hold 'expenses:update'
 * permission generally. The workspace owner is exempt (there's no one above
 * an owner to approve on their behalf, matching how Deal/Client single-owner
 * actions work elsewhere in this codebase).
 */
function isSelfApproval(req: Request, expense: any): boolean {
  const accountType = (req as any).accountType;
  if (accountType === 'owner') return false;
  const actorId = String((req as any).userId);
  if (expense.employeeId && String(expense.employeeId) === actorId) return true;
  if (String(expense.createdBy) === actorId) return true;
  return false;
}

export async function approveExpense(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }
    if (!['SUBMITTED', 'UNDER_REVIEW', 'RESUBMITTED'].includes(expense.status)) {
      res.status(409).json({ message: `Cannot approve an expense in ${expense.status} status` });
      return;
    }
    if (isSelfApproval(req, expense)) {
      res.status(403).json({ message: 'You cannot approve your own expense' });
      return;
    }

    const { approvedAmount, note } = req.body || {};
    const finalAmount = approvedAmount != null ? Number(approvedAmount) : expense.totalAmount;
    if (!Number.isFinite(finalAmount) || finalAmount < 0) {
      res.status(400).json({ message: 'approvedAmount must be a non-negative number' });
      return;
    }
    if (finalAmount > expense.totalAmount) {
      res.status(400).json({ message: 'approvedAmount cannot exceed the claimed/entered amount' });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    expense.status = 'APPROVED';
    expense.approvedAmount = finalAmount;
    expense.paymentStatus = expense.reimbursementRequired || expense.expenseType === 'COMPANY' ? 'PENDING' : 'NOT_APPLICABLE';
    expense.approvalHistory.push({
      action: 'APPROVED', at: now, actorId: actor.id, actorModel: actor.model, actorName,
      note, approvedAmount: finalAmount,
    } as any);

    await expense.save();
    res.json({ message: 'Expense approved', expense: await enrichExpense(expense.toObject()) });
  } catch (err) {
    console.error('[expenses/approve]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── REJECT ─────────────────────────────────────────────────────────────────
export async function rejectExpense(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }
    if (!['SUBMITTED', 'UNDER_REVIEW', 'RESUBMITTED'].includes(expense.status)) {
      res.status(409).json({ message: `Cannot reject an expense in ${expense.status} status` });
      return;
    }
    if (isSelfApproval(req, expense)) {
      res.status(403).json({ message: 'You cannot reject your own expense' });
      return;
    }

    const { reason } = req.body || {};
    if (!reason || !String(reason).trim()) {
      res.status(400).json({ message: 'A rejection reason is required' });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    expense.status = 'REJECTED';
    expense.approvalHistory.push({
      action: 'REJECTED', at: now, actorId: actor.id, actorModel: actor.model, actorName,
      note: String(reason).trim(),
    } as any);

    await expense.save();
    res.json({ message: 'Expense rejected', expense: await enrichExpense(expense.toObject()) });
  } catch (err) {
    console.error('[expenses/reject]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── REIMBURSEMENT / PAYMENT LIFECYCLE ─────────────────────────────────────
// Deliberately separate from Approve/Reject (handover doc §13 "The system
// should clearly separate Expense Approval from Reimbursement Payment").
async function transitionPaymentStatus(req: Request, res: Response, opts: {
  from: string[]; to: typeof EXPENSE_PAYMENT_STATUSES[number]; requireReference?: boolean; label: string;
}): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }
    if (expense.status !== 'APPROVED') {
      res.status(409).json({ message: 'Only an approved expense can have its payment/reimbursement processed' });
      return;
    }
    if (opts.to === 'PAID' && expense.expenseType === 'COMPANY' && expense.vendorId) {
      const reference = financeText(req.body?.paymentReference, 'Payment reference', 120, true)!;
      const requested = req.body?.paymentAmount;
      const prior = expense.vendorPayments?.find(payment => payment.reference.toLowerCase() === reference.toLowerCase());
      const factor = currencyFactor(expense.currency);
      const paidMinor = expense.vendorPaidMinor ?? 0;
      const dueMinor = Math.round((expense.approvedAmount ?? expense.totalAmount) * factor) - paidMinor;
      const amountMinor = requested === undefined ? prior?.amountMinor ?? dueMinor : parseMinorAmount(requested, expense.currency);
      if (prior) {
        if (prior.amountMinor !== amountMinor) throw new FinanceError(409, 'PAYMENT_REFERENCE_USED', 'This payment reference is already recorded for a different amount.');
        res.json({ message: 'Payment already recorded', expense: await enrichExpense(expense.toObject()) });
        return;
      }
      if (![...opts.from, 'FAILED', 'CANCELLED'].includes(expense.paymentStatus)) throw new FinanceError(409, 'VENDOR_PAYMENT_LOCKED', 'This vendor expense is not awaiting payment.');
      if (amountMinor <= 0 || amountMinor > dueMinor) {
        throw new FinanceError(422, 'PAYMENT_EXCEEDS_BALANCE', 'Enter a payment amount within the remaining vendor balance.');
      }
      const actor = currentActor(req);
      const actorName = await resolveActorName(actor.id, actor.model);
      const now = new Date();
      const fullyPaid = amountMinor === dueMinor;
      const paymentMode = req.body?.paymentMode;
      const updated = await Expense.findOneAndUpdate({
        _id: expense._id, workspaceId, isDeleted: false, status: 'APPROVED', paymentStatus: expense.paymentStatus,
        vendorPaidMinor: expense.vendorPaidMinor ?? { $exists: false },
      }, {
        $set: {
          vendorPaidMinor: paidMinor + amountMinor, paymentStatus: fullyPaid ? 'PAID' : 'PENDING',
          paymentDate: now, paymentReference: reference,
          ...(fullyPaid ? { accountingStatus: 'RECORDED' } : {}),
          ...(paymentMode && EXPENSE_PAYMENT_MODES.includes(paymentMode) ? { paymentMode } : {}),
        },
        $push: {
          vendorPayments: { amountMinor, reference, at: now, actorId: actor.id },
          approvalHistory: { action: 'APPROVED', at: now, actorId: actor.id, actorModel: actor.model, actorName,
            note: fullyPaid ? 'Vendor payment completed' : 'Partial vendor payment recorded' },
        },
      }, { returnDocument: 'after', runValidators: true });
      if (!updated) throw new FinanceError(409, 'VENDOR_PAYMENT_CHANGED', 'The vendor balance changed. Reload and retry.');
      res.json({ message: fullyPaid ? 'Marked as paid' : 'Partial payment recorded', expense: await enrichExpense(updated.toObject()) });
      return;
    }
    if (!opts.from.includes(expense.paymentStatus)) {
      res.status(409).json({ message: `Cannot ${opts.label} from ${expense.paymentStatus} status` });
      return;
    }

    // req.body can be `undefined` (not `{}`) when the request has no JSON
    // body at all — e.g. "Mark Processing"/"Cancel" fire with no payload, and
    // express.json() only populates req.body when a JSON body is actually
    // sent. Default it so destructuring never throws.
    const { paymentReference, paymentMode, note } = req.body || {};
    if (opts.requireReference && (!paymentReference || !String(paymentReference).trim())) {
      res.status(400).json({ message: 'paymentReference is required' });
      return;
    }

    const previousPaymentStatus = expense.paymentStatus;
    expense.paymentStatus = opts.to;
    if (opts.to === 'PAID') {
      expense.paymentDate = new Date();
      expense.paymentReference = paymentReference || expense.paymentReference;
      if (paymentMode && EXPENSE_PAYMENT_MODES.includes(paymentMode)) expense.paymentMode = paymentMode;
      expense.accountingStatus = 'RECORDED';
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const activity = {
      action: 'APPROVED', // payment events are logged as notes on the approval trail rather than a new enum, keeping one chronological history
      at: new Date(), actorId: actor.id, actorModel: actor.model, actorName,
      note: `Payment/reimbursement ${opts.label}${note ? ` — ${note}` : ''}`,
    } as const;

    if (expense.expenseType === 'COMPANY' && expense.vendorId) {
      const updated = await Expense.findOneAndUpdate({
        _id: expense._id, workspaceId, isDeleted: false, status: 'APPROVED', paymentStatus: previousPaymentStatus,
        vendorPaidMinor: expense.vendorPaidMinor ?? { $exists: false },
      }, {
        $set: { paymentStatus: opts.to }, $push: { approvalHistory: activity },
      }, { returnDocument: 'after', runValidators: true });
      if (!updated) throw new FinanceError(409, 'VENDOR_PAYMENT_CHANGED', 'The vendor balance changed. Reload and retry.');
      res.json({ message: `Marked as ${opts.to.toLowerCase()}`, expense: await enrichExpense(updated.toObject()) });
      return;
    }
    expense.approvalHistory.push(activity);

    await expense.save();
    res.json({ message: `Marked as ${opts.to.toLowerCase()}`, expense: await enrichExpense(expense.toObject()) });
  } catch (err: any) {
    // Log full detail server-side, and — outside production — also surface it
    // in the response body. This exists purely so the real cause shows up in
    // the browser's Network tab (which is easy to screenshot/copy) instead of
    // only in a terminal that may not be watched. Remove/guard harder before
    // shipping to a real production environment.
    if (err instanceof FinanceError) { res.status(err.status).json({ message: err.message, code: err.code }); return; }
    console.error(`[expenses/${opts.label}]`, err?.name, err?.message, err?.errors || err);
    const debug =
      process.env.NODE_ENV === 'production'
        ? undefined
        : {
            name: err?.name,
            message: err?.message,
            // Mongoose ValidationError: per-path details (exactly which field/subdoc failed)
            errors: err?.errors
              ? Object.fromEntries(
                  Object.entries(err.errors).map(([k, v]: [string, any]) => [k, v?.message])
                )
              : undefined,
          };
    res.status(500).json({ message: 'Server error', ...(debug ? { debug } : {}) });
  }
}

export const processReimbursement = (req: Request, res: Response) =>
  transitionPaymentStatus(req, res, { from: ['PENDING', 'FAILED'], to: 'PROCESSING', label: 'processing' });

export const markReimbursementPaid = (req: Request, res: Response) =>
  transitionPaymentStatus(req, res, { from: ['PENDING', 'PROCESSING'], to: 'PAID', requireReference: true, label: 'paid' });

export const markReimbursementFailed = (req: Request, res: Response) =>
  transitionPaymentStatus(req, res, { from: ['PROCESSING'], to: 'FAILED', label: 'failed' });

export const cancelReimbursement = (req: Request, res: Response) =>
  transitionPaymentStatus(req, res, { from: ['PENDING', 'PROCESSING', 'FAILED'], to: 'CANCELLED', label: 'cancelled' });

// ─── DOCUMENTS ──────────────────────────────────────────────────────────────
// The file itself is uploaded via the generic /api/files flow (module:
// 'expenseDocument', entityId: expense._id) — this just attaches the
// already-confirmed FileAsset to the expense's own document list.
export async function attachDocument(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { fileId, docType } = req.body;
    if (!fileId) { res.status(400).json({ message: 'fileId is required' }); return; }

    const accessFilter = await getExpenseAccessFilter(req, workspaceId);
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false, ...accessFilter });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }

    const file = await FileAsset.findOne({ _id: fileId, workspaceId, status: 'confirmed', module: 'expenseDocument' });
    if (!file) { res.status(400).json({ message: 'File not found or not yet confirmed' }); return; }

    const actor = currentActor(req);
    expense.documents.push({
      fileId: file._id, key: file.key, name: file.originalName,
      docType: ['receipt', 'invoice', 'bill', 'payment_proof', 'other'].includes(docType) ? docType : 'receipt',
      uploadedAt: new Date(), uploadedBy: actor.id, uploadedByModel: actor.model,
    } as any);

    await expense.save();
    res.status(201).json({ message: 'Document attached', expense: await enrichExpense(expense.toObject()) });
  } catch (err) {
    console.error('[expenses/attachDocument]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function removeDocument(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const accessFilter = await getExpenseAccessFilter(req, workspaceId);
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false, ...accessFilter });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }

    const doc = (expense.documents as any).id(req.params.documentId);
    if (!doc) { res.status(404).json({ message: 'Document not found' }); return; }

    try { await deleteObject(doc.key); } catch (err) { console.error('[expenses/removeDocument] S3 cleanup failed', err); }
    doc.deleteOne();
    await expense.save();
    res.json({ message: 'Document removed', expense: await enrichExpense(expense.toObject()) });
  } catch (err) {
    console.error('[expenses/removeDocument]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── COMMENTS ─────────────────────────────────────────────────────────────
export async function addComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { text } = req.body;
    if (!text || !String(text).trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const accessFilter = await getExpenseAccessFilter(req, workspaceId, 'read');
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false, ...accessFilter });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);

    expense.comments.push({
      text: String(text).trim(), authorId: actor.id, authorModel: actor.model,
      authorName: actorName, createdAt: new Date(), editedAt: null,
    } as any);

    await expense.save();
    res.status(201).json({ message: 'Comment added', expense: await enrichExpense(expense.toObject()) });
  } catch (err) {
    console.error('[expenses/addComment]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function deleteComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const accessFilter = await getExpenseAccessFilter(req, workspaceId);
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false, ...accessFilter });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }

    const comment = (expense.comments as any).id(req.params.commentId);
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const actor = currentActor(req);
    if (String(comment.authorId) !== String(actor.id)) {
      res.status(403).json({ message: 'Only the comment author can delete this comment' });
      return;
    }

    comment.deleteOne();
    await expense.save();
    res.json({ message: 'Comment deleted', expense: await enrichExpense(expense.toObject()) });
  } catch (err) {
    console.error('[expenses/deleteComment]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── DELETE (soft; DRAFT only — anything submitted must be rejected/cancelled instead) ──
export async function deleteExpense(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const accessFilter = await getExpenseAccessFilter(req, workspaceId);
    const expense = await Expense.findOne({ _id: req.params.id, workspaceId, isDeleted: false, ...accessFilter });
    if (!expense) { res.status(404).json({ message: 'Expense not found' }); return; }
    if (expense.status !== 'DRAFT') {
      res.status(409).json({ message: 'Only a DRAFT expense can be deleted — reject or cancel a submitted one instead' });
      return;
    }

    expense.isDeleted = true;
    expense.deletedAt = new Date();
    await expense.save();
    res.json({ message: 'Expense deleted' });
  } catch (err) {
    console.error('[expenses/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── DASHBOARD (KPIs + aggregations) ───────────────────────────────────────
// Supports the date-range presets client-side (the client sends resolved
// dateFrom/dateTo) — this endpoint only ever returns aggregate numbers, never
// raw transaction rows (§29).
export async function getDashboard(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { dateFrom, dateTo } = req.query;

    const match: Record<string, any> = { workspaceId: new mongoose.Types.ObjectId(String(workspaceId)), isDeleted: false };
    if (dateFrom || dateTo) {
      match.expenseDate = {};
      if (dateFrom) match.expenseDate.$gte = new Date(String(dateFrom));
      if (dateTo) match.expenseDate.$lte = new Date(String(dateTo));
    }

    const [kpis] = await Expense.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          totalExpenses: { $sum: '$totalAmount' },
          totalCount: { $sum: 1 },
          approvedAmount: { $sum: { $cond: [{ $eq: ['$status', 'APPROVED'] }, '$totalAmount', 0] } },
          pendingAmount: { $sum: { $cond: [{ $in: ['$status', ['SUBMITTED', 'UNDER_REVIEW', 'RESUBMITTED']] }, '$totalAmount', 0] } },
          rejectedAmount: { $sum: { $cond: [{ $eq: ['$status', 'REJECTED'] }, '$totalAmount', 0] } },
          paidAmount: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'PAID'] }, '$totalAmount', 0] } },
          pendingReimbursement: { $sum: { $cond: [{ $and: [{ $eq: ['$expenseType', 'EMPLOYEE_CLAIM'] }, { $in: ['$paymentStatus', ['PENDING', 'PROCESSING']] }] }, '$totalAmount', 0] } },
          companyExpenses: { $sum: { $cond: [{ $eq: ['$expenseType', 'COMPANY'] }, '$totalAmount', 0] } },
          employeeClaims: { $sum: { $cond: [{ $eq: ['$expenseType', 'EMPLOYEE_CLAIM'] }, '$totalAmount', 0] } },
          taxAmount: { $sum: '$taxAmount' },
        },
      },
    ]);

    const byCategory = await Expense.aggregate([
      { $match: match },
      { $group: { _id: '$categoryId', total: { $sum: '$totalAmount' }, count: { $sum: 1 } } },
      { $lookup: { from: 'expensecategories', localField: '_id', foreignField: '_id', as: 'category' } },
      { $unwind: { path: '$category', preserveNullAndEmptyArrays: true } },
      { $project: { _id: 0, categoryId: '$_id', name: '$category.name', total: 1, count: 1 } },
      { $sort: { total: -1 } },
      { $limit: 15 },
    ]);

    const byDepartment = await Expense.aggregate([
      { $match: { ...match, departmentId: { $ne: null } } },
      { $group: { _id: '$departmentId', total: { $sum: '$totalAmount' }, count: { $sum: 1 } } },
      { $lookup: { from: 'departments', localField: '_id', foreignField: '_id', as: 'department' } },
      { $unwind: { path: '$department', preserveNullAndEmptyArrays: true } },
      { $project: { _id: 0, departmentId: '$_id', name: '$department.name', total: 1, count: 1 } },
      { $sort: { total: -1 } },
      { $limit: 15 },
    ]);

    const byVendor = await Expense.aggregate([
      { $match: { ...match, vendorId: { $ne: null } } },
      { $group: { _id: '$vendorId', total: { $sum: '$totalAmount' }, count: { $sum: 1 } } },
      { $lookup: { from: 'expensevendors', localField: '_id', foreignField: '_id', as: 'vendor' } },
      { $unwind: { path: '$vendor', preserveNullAndEmptyArrays: true } },
      { $project: { _id: 0, vendorId: '$_id', name: '$vendor.name', total: 1, count: 1 } },
      { $sort: { total: -1 } },
      { $limit: 15 },
    ]);

    const byPaymentMode = await Expense.aggregate([
      { $match: match },
      { $group: { _id: '$paymentMode', total: { $sum: '$totalAmount' }, count: { $sum: 1 } } },
      { $sort: { total: -1 } },
    ]);

    // Daily trend for the matched range — capped implicitly by the caller's
    // dateFrom/dateTo; group by calendar day (server timezone).
    const dailyTrend = await Expense.aggregate([
      { $match: match },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$expenseDate' } }, total: { $sum: '$totalAmount' }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);

    res.json({
      kpis: kpis || {
        totalExpenses: 0, totalCount: 0, approvedAmount: 0, pendingAmount: 0, rejectedAmount: 0,
        paidAmount: 0, pendingReimbursement: 0, companyExpenses: 0, employeeClaims: 0, taxAmount: 0,
      },
      byCategory, byDepartment, byVendor, byPaymentMode, dailyTrend,
    });
  } catch (err) {
    console.error('[expenses/dashboard]', err);
    res.status(500).json({ message: 'Server error' });
  }
}