import mongoose, { Document, Schema } from 'mongoose';

/**
 * Immutable audit trail for the Payroll module (spec §22 — "Who / What /
 * When / Object / Before / After / Reason"). Same free-form-field pattern
 * as `EmployeeAuditLog`, generalized with an `entityType` discriminator
 * since Payroll has many auditable entity types (config, salary, run,
 * approval, lock, payslip...) rather than just one.
 *
 * Never updated or deleted once written — controllers only ever `create()`
 * here, never touch existing rows.
 */

export const PAYROLL_AUDIT_ENTITY_TYPES = [
  'PayrollConfiguration', 'PayrollGroup', 'PayrollPeriod',
  'SalaryComponent', 'SalaryStructure', 'EmployeeSalary', 'SalaryRevision',
  'PayrollRun', 'PayrollAdjustment', 'Payslip', 'Loan',
  // Phase 6/7 additions
  'StatutoryRule', 'TaxSlab', 'TaxDeclaration', 'Form16', 'BankPayment', 'PayrollAccountingEntry',
] as const;
export type PayrollAuditEntityType = typeof PAYROLL_AUDIT_ENTITY_TYPES[number];

export interface IPayrollAuditLog extends Document {
  workspaceId: mongoose.Types.ObjectId;
  entityType: PayrollAuditEntityType;
  entityId: mongoose.Types.ObjectId;
  action: string; // e.g. "CREATE", "UPDATE", "APPROVE", "LOCK", "REGENERATE"
  before?: unknown;
  after?: unknown;
  reason?: string;
  actorId: mongoose.Types.ObjectId;
  actorModel: 'User' | 'TeamMember';
  actorName: string;
  ip?: string;
  at: Date;
}

const PayrollAuditLogSchema = new Schema<IPayrollAuditLog>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    entityType: { type: String, enum: PAYROLL_AUDIT_ENTITY_TYPES, required: true },
    entityId: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, required: true },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    reason: { type: String, trim: true },
    actorId: { type: Schema.Types.ObjectId, required: true },
    actorModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    actorName: { type: String, required: true },
    ip: { type: String },
    at: { type: Date, default: () => new Date() },
  },
  { timestamps: false }
);

PayrollAuditLogSchema.index({ workspaceId: 1, entityType: 1, entityId: 1, at: -1 });
PayrollAuditLogSchema.index({ workspaceId: 1, at: -1 });

export default mongoose.model<IPayrollAuditLog>('PayrollAuditLog', PayrollAuditLogSchema);
