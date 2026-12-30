import mongoose, { Document, Schema } from 'mongoose';

/**
 * A generated payslip (spec §9, §12.4). Snapshot fields are copied from the
 * `PayrollEmployee` row at generation time — a payslip is a document, not a
 * live view, so it stays byte-identical on every future render/download
 * even if the underlying run is later adjusted (a new payroll or off-cycle
 * run handles that; this payslip is simply superseded by a new one).
 *
 * `regenerate()` bumps `version` and appends to `regenerationHistory`
 * rather than mutating the previous snapshot away — spec §9.2
 * "Regeneration must preserve payroll version and create an audit event."
 * The PDF itself is never stored (no S3 write) — it is streamed fresh from
 * this snapshot on every view/download, same pattern as
 * `streamCommercialDocumentPdf` for Quotations/Invoices in this codebase,
 * which keeps "payslip files must not be publicly accessible" (spec §21)
 * trivially true: there is no file, only an authenticated render.
 */

export const PAYSLIP_STATUSES = ['GENERATED', 'PUBLISHED', 'UNPUBLISHED'] as const;
export type PayslipStatus = typeof PAYSLIP_STATUSES[number];

export const PAYSLIP_TYPES = ['regular', 'off_cycle', 'full_and_final'] as const;
export type PayslipType = typeof PAYSLIP_TYPES[number];

export interface IPayslipLineItem {
  code: string;
  name: string;
  amount: number;
}
const PayslipLineItemSchema = new Schema<IPayslipLineItem>(
  { code: String, name: String, amount: Number },
  { _id: false }
);

export interface IPayslipYtdSummary {
  grossYTD: number;
  deductionsYTD: number;
  netYTD: number;
  taxYTD: number;
}
const PayslipYtdSummarySchema = new Schema<IPayslipYtdSummary>(
  { grossYTD: Number, deductionsYTD: Number, netYTD: Number, taxYTD: Number },
  { _id: false }
);

export interface IPayslipRegenerationEntry {
  version: number;
  at: Date;
  byId: mongoose.Types.ObjectId;
  byModel: 'User' | 'TeamMember';
  reason?: string;
}
const PayslipRegenerationEntrySchema = new Schema<IPayslipRegenerationEntry>(
  {
    version: { type: Number, required: true },
    at: { type: Date, default: () => new Date() },
    byId: { type: Schema.Types.ObjectId, refPath: 'regenerationHistory.byModel', required: true },
    byModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    reason: { type: String, trim: true },
  },
  { _id: false }
);

export interface IPayslip extends Document {
  workspaceId: mongoose.Types.ObjectId;

  payslipNumber: string; // "PS-2026-09-EMP000123", unique per workspace
  payrollRunId: mongoose.Types.ObjectId;
  payrollEmployeeId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;

  period: string;         // "YYYY-MM"
  payslipType: PayslipType;
  version: number;

  // Frozen snapshot — see file header.
  employeeSnapshot: { name: string; employeeCode?: string; designation?: string; department?: string; joiningDate?: Date | null };
  attendanceSummary: { workingDays: number; presentDays: number; paidLeaveDays: number; lopDays: number };
  earnings: IPayslipLineItem[];
  deductions: IPayslipLineItem[];
  employerContributions: IPayslipLineItem[];
  grossPay: number;
  totalDeductions: number;
  netPay: number;
  ytd: IPayslipYtdSummary;

  status: PayslipStatus;
  generatedAt: Date;
  publishedAt?: Date | null;
  regenerationHistory: IPayslipRegenerationEntry[];
}

const PayslipSchema = new Schema<IPayslip>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    payslipNumber: { type: String, required: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', required: true },
    payrollEmployeeId: { type: Schema.Types.ObjectId, ref: 'PayrollEmployee', required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },

    period: { type: String, required: true },
    payslipType: { type: String, enum: PAYSLIP_TYPES, default: 'regular' },
    version: { type: Number, default: 1 },

    employeeSnapshot: {
      name: String, employeeCode: String, designation: String, department: String, joiningDate: Date,
    },
    attendanceSummary: {
      workingDays: Number, presentDays: Number, paidLeaveDays: Number, lopDays: Number,
    },
    earnings: { type: [PayslipLineItemSchema], default: [] },
    deductions: { type: [PayslipLineItemSchema], default: [] },
    employerContributions: { type: [PayslipLineItemSchema], default: [] },
    grossPay: { type: Number, default: 0 },
    totalDeductions: { type: Number, default: 0 },
    netPay: { type: Number, default: 0 },
    ytd: { type: PayslipYtdSummarySchema, default: () => ({}) },

    status: { type: String, enum: PAYSLIP_STATUSES, default: 'GENERATED' },
    generatedAt: { type: Date, default: () => new Date() },
    publishedAt: { type: Date, default: null },
    regenerationHistory: { type: [PayslipRegenerationEntrySchema], default: [] },
  },
  { timestamps: true }
);

PayslipSchema.index({ workspaceId: 1, payslipNumber: 1 }, { unique: true });
PayslipSchema.index({ workspaceId: 1, employeeId: 1, period: -1 });
PayslipSchema.index({ workspaceId: 1, payrollRunId: 1 });
// One current payslip per (employee, payrollEmployee row) — regenerate replaces it in place (version++), never duplicates.
PayslipSchema.index({ payrollEmployeeId: 1 }, { unique: true });

export default mongoose.model<IPayslip>('Payslip', PayslipSchema);
