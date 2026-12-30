import mongoose, { Document, Schema } from 'mongoose';
import { EXPENSE_PAYMENT_MODES, ExpensePaymentMode } from './ExpensePolicy';

/**
 * Expense — the single master transaction covering BOTH an employee
 * reimbursement claim and a company expense entered directly by HR/Admin/
 * Finance (handover doc §20/§22 "Core Expense Data Object" already unifies
 * these into one object shape with expense_type as the discriminator, so a
 * single collection — not separate Expense + ExpenseClaim collections —
 * keeps "All Expenses" a genuine single centralized register instead of a
 * UNION query across two tables).
 *
 * Deliberately NOT split into separate ExpenseApproval / ExpenseReimbursement
 * / ExpensePayment / ExpenseAuditLog collections — approvalHistory and
 * comments are embedded subdocuments (same pattern as Client.activity /
 * Invoice.auditTrail already in this codebase), and reimbursement/payment
 * tracking is a handful of top-level fields (paymentStatus, paidAmount,
 * paymentDate, paymentReference) rather than a joined collection. This keeps
 * "get one expense + its full history" a single findOne with no populate
 * fan-out, matching how Client and Invoice are read in this codebase.
 *
 * Cross-module reuse: department -> existing Department model, clientId ->
 * existing Client model (Client Directory). No dedicated ExpenseCostCenter /
 * ExpenseProject collections — costCenter and project are free-text fields
 * (a "cost center" here is a label, not a budgeted entity — ExpenseBudget is
 * an explicitly deferred phase-7 feature per the handover doc).
 */

export const EXPENSE_TYPES = ['EMPLOYEE_CLAIM', 'COMPANY'] as const;
export type ExpenseType = typeof EXPENSE_TYPES[number];

// Approval/claim lifecycle (handover doc §7, §28)
export const EXPENSE_STATUSES = [
  'DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'RESUBMITTED',
] as const;
export type ExpenseStatus = typeof EXPENSE_STATUSES[number];

// Reimbursement (employee claim) OR payment (company expense) tracking —
// unified under one field per the "Expense Approval vs Reimbursement
// Payment" separation principle in §13: the same state machine describes
// "we owe the employee" and "we owe the vendor/paid this directly".
export const EXPENSE_PAYMENT_STATUSES = [
  'NOT_APPLICABLE', 'PENDING', 'PROCESSING', 'PAID', 'FAILED', 'CANCELLED',
] as const;
export type ExpensePaymentStatus = typeof EXPENSE_PAYMENT_STATUSES[number];

export const EXPENSE_ACCOUNTING_STATUSES = ['PENDING', 'RECORDED'] as const;
export type ExpenseAccountingStatus = typeof EXPENSE_ACCOUNTING_STATUSES[number];

export interface IExpensePolicyViolation {
  policyId:   mongoose.Types.ObjectId;
  policyName: string;
  rule:       string;   // e.g. 'maxAmount', 'dailyLimit', 'categoryLimit'
  message:    string;
  severity:   'warning' | 'blocking';
}

const PolicyViolationSchema = new Schema<IExpensePolicyViolation>(
  {
    policyId:   { type: Schema.Types.ObjectId, ref: 'ExpensePolicy', required: true },
    policyName: { type: String, required: true },
    rule:       { type: String, required: true },
    message:    { type: String, required: true },
    severity:   { type: String, enum: ['warning', 'blocking'], required: true },
  },
  { _id: false }
);

export interface IExpenseDocument {
  _id:         mongoose.Types.ObjectId;
  fileId:      mongoose.Types.ObjectId; // FileAsset _id (src/models/FileAsset.ts)
  key:         string;                  // S3 key snapshot, for cheap existence checks
  name:        string;
  docType:     'receipt' | 'invoice' | 'bill' | 'payment_proof' | 'other';
  uploadedAt:  Date;
  uploadedBy:  mongoose.Types.ObjectId;
  uploadedByModel: 'User' | 'TeamMember';
}

const ExpenseDocumentSchema = new Schema<IExpenseDocument>(
  {
    fileId:  { type: Schema.Types.ObjectId, ref: 'FileAsset', required: true },
    key:     { type: String, required: true },
    name:    { type: String, required: true },
    docType: { type: String, enum: ['receipt', 'invoice', 'bill', 'payment_proof', 'other'], default: 'receipt' },
    uploadedAt: { type: Date, default: () => new Date() },
    uploadedBy: { type: Schema.Types.ObjectId, refPath: 'documents.uploadedByModel', required: true },
    uploadedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { _id: true }
);

export interface IExpenseApprovalEntry {
  action:  'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'RESUBMITTED' | 'RECALLED';
  at:      Date;
  actorId?:    mongoose.Types.ObjectId;
  actorModel?: 'User' | 'TeamMember';
  actorName:   string;
  note?:       string;
  approvedAmount?: number; // recorded when action === 'APPROVED' and it differs from the claim
}

const ApprovalEntrySchema = new Schema<IExpenseApprovalEntry>(
  {
    action: { type: String, enum: ['SUBMITTED', 'APPROVED', 'REJECTED', 'RESUBMITTED', 'RECALLED'], required: true },
    at:     { type: Date, default: () => new Date() },
    actorId:    { type: Schema.Types.ObjectId, refPath: 'approvalHistory.actorModel' },
    actorModel: { type: String, enum: ['User', 'TeamMember'] },
    actorName:  { type: String, required: true },
    note:       { type: String, trim: true },
    approvedAmount: { type: Number },
  },
  { _id: false }
);

export interface IExpenseComment {
  _id:         mongoose.Types.ObjectId;
  text:        string;
  authorId:    mongoose.Types.ObjectId;
  authorModel: 'User' | 'TeamMember';
  authorName:  string;
  createdAt:   Date;
  editedAt?:   Date | null;
}

const CommentSchema = new Schema<IExpenseComment>(
  {
    text:        { type: String, required: true, trim: true },
    authorId:    { type: Schema.Types.ObjectId, refPath: 'comments.authorModel', required: true },
    authorModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    authorName:  { type: String, required: true },
    createdAt:   { type: Date, default: () => new Date() },
    editedAt:    { type: Date, default: null },
  },
  { _id: true }
);

export interface IExpense extends Document {
  workspaceId: mongoose.Types.ObjectId;

  expenseNumber: string; // e.g. EXP-2026-000123, unique per workspace, immutable once assigned
  expenseType:   ExpenseType;

  expenseDate:   Date;
  submittedAt?:  Date | null;

  categoryId:    mongoose.Types.ObjectId;
  subCategoryId?: mongoose.Types.ObjectId | null;
  description:   string;

  vendorId?:      mongoose.Types.ObjectId | null;
  invoiceNumber?: string;
  invoiceDate?:   Date | null;
  vendorDueDate?: Date | null;
  vendorPaidMinor?: number;
  vendorPayments?: { amountMinor: number; reference: string; at: Date; actorId: mongoose.Types.ObjectId }[];

  taxApplicable: boolean;
  taxRatePercent: number;
  taxType?:       string; // e.g. 'GST', 'VAT'
  taxInvoiceRef?: string;

  amount:      number; // pre-tax
  taxAmount:   number; // computed, amount * taxRatePercent / 100 unless overridden
  totalAmount: number; // amount + taxAmount, kept denormalized for fast list/aggregation queries
  currency:    string;

  departmentId?: mongoose.Types.ObjectId | null;
  costCenter?:   string;
  project?:      string;
  clientId?:     mongoose.Types.ObjectId | null; // Client Directory
  businessUnit?: string;

  paymentMode: ExpensePaymentMode;
  paidBy:      'COMPANY' | 'EMPLOYEE';
  paymentDate?: Date | null;
  paymentReference?: string;
  payrollRunId?: mongoose.Types.ObjectId | null;      // set when a payroll run reimbursed this claim (reversible on Unlock)
  payrollPrevPaymentStatus?: ExpensePaymentStatus | null;
  payrollPrevAccountingStatus?: ExpenseAccountingStatus | null;

  // Employee claim fields — only meaningful when expenseType === 'EMPLOYEE_CLAIM'
  employeeId?:   mongoose.Types.ObjectId | null;
  claimAmount?:  number | null;       // what the employee asked for (usually === totalAmount)
  approvedAmount?: number | null;     // what was actually approved (may differ from claim)
  reimbursementRequired: boolean;

  status:            ExpenseStatus;
  paymentStatus:     ExpensePaymentStatus;
  accountingStatus:  ExpenseAccountingStatus;

  policyViolations: IExpensePolicyViolation[];

  documents: IExpenseDocument[];
  approvalHistory: IExpenseApprovalEntry[];
  comments:  IExpenseComment[];

  tags:  string[];
  notes?: string;

  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';

  isDeleted: boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const ExpenseSchema = new Schema<IExpense>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    expenseNumber: { type: String, required: true, trim: true },
    expenseType:   { type: String, enum: EXPENSE_TYPES, required: true },

    expenseDate:  { type: Date, required: true },
    submittedAt:  { type: Date, default: null },

    categoryId:    { type: Schema.Types.ObjectId, ref: 'ExpenseCategory', required: true },
    subCategoryId: { type: Schema.Types.ObjectId, ref: 'ExpenseCategory', default: null },
    description:   { type: String, required: true, trim: true },

    vendorId:      { type: Schema.Types.ObjectId, ref: 'ExpenseVendor', default: null },
    invoiceNumber: { type: String, trim: true },
    invoiceDate:   { type: Date, default: null },
    vendorDueDate: { type: Date, default: null },
    vendorPaidMinor: { type: Number, min: 0 },
    vendorPayments: { type: [{
      _id: false, amountMinor: { type: Number, required: true, min: 1 },
      reference: { type: String, required: true }, at: { type: Date, required: true }, actorId: Schema.Types.ObjectId,
    }], default: undefined },

    taxApplicable:  { type: Boolean, default: false },
    taxRatePercent: { type: Number, default: 0, min: 0, max: 100 },
    taxType:        { type: String, trim: true },
    taxInvoiceRef:  { type: String, trim: true },

    amount:      { type: Number, required: true, min: 0 },
    taxAmount:   { type: Number, default: 0, min: 0 },
    totalAmount: { type: Number, required: true, min: 0 },
    currency:    { type: String, required: true, default: 'INR' },

    departmentId: { type: Schema.Types.ObjectId, ref: 'Department', default: null },
    costCenter:   { type: String, trim: true },
    project:      { type: String, trim: true },
    clientId:     { type: Schema.Types.ObjectId, ref: 'Client', default: null },
    businessUnit: { type: String, trim: true },

    paymentMode: { type: String, enum: EXPENSE_PAYMENT_MODES, required: true },
    paidBy:      { type: String, enum: ['COMPANY', 'EMPLOYEE'], required: true },
    paymentDate: { type: Date, default: null },
    paymentReference: { type: String, trim: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', default: null },
    payrollPrevPaymentStatus: { type: String, default: null },
    payrollPrevAccountingStatus: { type: String, default: null },

    employeeId:    { type: Schema.Types.ObjectId, ref: 'TeamMember', default: null },
    claimAmount:   { type: Number, default: null, min: 0 },
    approvedAmount: { type: Number, default: null, min: 0 },
    reimbursementRequired: { type: Boolean, default: false },

    status:           { type: String, enum: EXPENSE_STATUSES, default: 'DRAFT' },
    paymentStatus:    { type: String, enum: EXPENSE_PAYMENT_STATUSES, default: 'NOT_APPLICABLE' },
    accountingStatus: { type: String, enum: EXPENSE_ACCOUNTING_STATUSES, default: 'PENDING' },

    policyViolations: { type: [PolicyViolationSchema], default: [] },

    documents:       { type: [ExpenseDocumentSchema], default: [] },
    approvalHistory: { type: [ApprovalEntrySchema], default: [] },
    comments:        { type: [CommentSchema], default: [] },

    tags:  { type: [String], default: [] },
    notes: { type: String, trim: true },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ExpenseSchema.index({ workspaceId: 1, expenseNumber: 1 }, { unique: true });
ExpenseSchema.index({ workspaceId: 1, isDeleted: 1, status: 1 });
ExpenseSchema.index({ workspaceId: 1, isDeleted: 1, expenseType: 1 });
ExpenseSchema.index({ workspaceId: 1, employeeId: 1, isDeleted: 1 });
ExpenseSchema.index({ workspaceId: 1, expenseDate: -1 });
ExpenseSchema.index({ workspaceId: 1, categoryId: 1 });
ExpenseSchema.index({ workspaceId: 1, vendorId: 1 });
ExpenseSchema.index({ workspaceId: 1, departmentId: 1 });
ExpenseSchema.index({ workspaceId: 1, paymentStatus: 1 });
ExpenseSchema.index({ description: 'text', expenseNumber: 'text', invoiceNumber: 'text' });

export default mongoose.model<IExpense>('Expense', ExpenseSchema);
