import mongoose, { Document, Schema } from 'mongoose';

/**
 * Expense Policy — configurable validation rules (handover doc §11).
 * Policy validation is advisory + workflow-shaping rather than a hard block
 * for every rule: maxAmount/dailyLimit/categoryLimits produce a recorded
 * "violation" that is stored on the Expense (policyViolations) and can be
 * required-acknowledged, while receiptRequiredAboveAmount and
 * approvalRequiredAboveAmount actually change what the submit flow demands
 * (see controllers/expenses.ts evaluatePolicy / submitExpense). Restricted
 * categories and disallowed payment modes DO hard-block submission — those
 * are compliance rules, not spending nudges.
 *
 * Multiple policies can be active at once (e.g. a company-wide policy plus a
 * department-specific one); evaluatePolicy() runs every policy that applies
 * to the expense (by category/department scoping) and merges violations.
 */

export interface IExpenseCategoryLimit {
  categoryId: mongoose.Types.ObjectId;
  maxAmount:  number;
}

const CategoryLimitSchema = new Schema<IExpenseCategoryLimit>(
  {
    categoryId: { type: Schema.Types.ObjectId, ref: 'ExpenseCategory', required: true },
    maxAmount:  { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

export const EXPENSE_PAYMENT_MODES = [
  'CASH', 'BANK_TRANSFER', 'CREDIT_CARD', 'DEBIT_CARD', 'UPI', 'CHEQUE', 'COMPANY_CARD', 'OTHER',
] as const;
export type ExpensePaymentMode = typeof EXPENSE_PAYMENT_MODES[number];

export interface IExpensePolicy extends Document {
  workspaceId: mongoose.Types.ObjectId;

  name:        string;
  description?: string;
  isActive:    boolean;

  // Scoping — empty array means "applies to all". Both can be set (AND'd).
  categoryIds:   mongoose.Types.ObjectId[];
  departmentIds: mongoose.Types.ObjectId[];

  // Rules
  maxAmount?:                   number | null; // per single expense
  dailyLimit?:                  number | null; // sum per employee per day
  categoryLimits:                IExpenseCategoryLimit[];
  receiptRequiredAboveAmount?:  number | null;
  approvalRequiredAboveAmount?: number | null;
  advanceRequiredAboveAmount?:  number | null;
  restrictedCategoryIds:         mongoose.Types.ObjectId[];
  allowedPaymentModes:            ExpensePaymentMode[]; // empty = all allowed
  reimbursementEligible:          boolean; // default eligibility for claims under this policy

  isDeleted: boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const ExpensePolicySchema = new Schema<IExpensePolicy>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    name:        { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    isActive:    { type: Boolean, default: true },

    categoryIds:   { type: [Schema.Types.ObjectId], ref: 'ExpenseCategory', default: [] },
    departmentIds: { type: [Schema.Types.ObjectId], ref: 'Department', default: [] },

    maxAmount:                   { type: Number, default: null, min: 0 },
    dailyLimit:                  { type: Number, default: null, min: 0 },
    categoryLimits:               { type: [CategoryLimitSchema], default: [] },
    receiptRequiredAboveAmount:  { type: Number, default: null, min: 0 },
    approvalRequiredAboveAmount: { type: Number, default: null, min: 0 },
    advanceRequiredAboveAmount:  { type: Number, default: null, min: 0 },
    restrictedCategoryIds:        { type: [Schema.Types.ObjectId], ref: 'ExpenseCategory', default: [] },
    allowedPaymentModes:           { type: [String], enum: EXPENSE_PAYMENT_MODES, default: [] },
    reimbursementEligible:         { type: Boolean, default: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ExpensePolicySchema.index({ workspaceId: 1, isDeleted: 1, isActive: 1 });
ExpensePolicySchema.index(
  { workspaceId: 1, name: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);

export default mongoose.model<IExpensePolicy>('ExpensePolicy', ExpensePolicySchema);
