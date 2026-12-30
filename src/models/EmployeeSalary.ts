import mongoose, { Document, Schema } from 'mongoose';

/**
 * An employee's effective-dated salary assignment (spec §3.6/§12.2). Every
 * change — initial assignment, a revision, a correction — creates a NEW
 * document rather than mutating one in place; the previous row's
 * `effectiveTo` is stamped to close it off. This is what makes "historical
 * salary must remain accessible" (spec §3.7) true by construction: nothing
 * is ever overwritten.
 *
 * `components` is a snapshot computed from the referenced SalaryStructure
 * version at assignment time — frozen so a later edit to the structure
 * template never silently changes what an already-assigned employee is
 * paid (they'd get a new version/revision instead, same principle as
 * SalaryStructureVersion).
 */

export interface IEmployeeSalaryComponent {
  componentId: mongoose.Types.ObjectId;
  code: string;
  name: string;
  category: 'earning' | 'deduction' | 'employer_contribution';
  amount: number; // monthly amount, already resolved from the component's calculation method at assignment time
}

const EmployeeSalaryComponentSchema = new Schema<IEmployeeSalaryComponent>(
  {
    componentId: { type: Schema.Types.ObjectId, ref: 'SalaryComponent', required: true },
    code: { type: String, required: true },
    name: { type: String, required: true },
    category: { type: String, enum: ['earning', 'deduction', 'employer_contribution'], required: true },
    amount: { type: Number, required: true },
  },
  { _id: false }
);

export const EMPLOYEE_SALARY_STATUSES = ['active', 'superseded', 'cancelled'] as const;
export type EmployeeSalaryStatus = typeof EMPLOYEE_SALARY_STATUSES[number];

export interface IEmployeeSalary extends Document {
  workspaceId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId; // ref TeamMember — the HRMS employee_id equivalent (spec §12.1: no duplicate employee master)

  salaryStructureId: mongoose.Types.ObjectId;
  salaryStructureVersionId: mongoose.Types.ObjectId;

  effectiveFrom: Date;
  effectiveTo?: Date | null; // null = current/open-ended

  annualCTC: number;
  monthlyCTC: number;
  currency: string;

  components: IEmployeeSalaryComponent[];

  payrollGroupId?: mongoose.Types.ObjectId | null;

  status: EmployeeSalaryStatus;

  sourceRevisionId?: mongoose.Types.ObjectId | null; // ref SalaryRevision, when this row was created by an approved revision
  reason: string; // "Initial assignment" | revision reason | "Correction" etc.

  bankAccountNumber?: string; // masked on all read paths except payroll.export/bank-file generation (spec §21) — stored so payroll doesn't need a second bank-details collection in this pass
  bankIfsc?: string;
  bankAccountName?: string;

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const EmployeeSalarySchema = new Schema<IEmployeeSalary>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId:  { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },

    salaryStructureId:        { type: Schema.Types.ObjectId, ref: 'SalaryStructure', required: true },
    salaryStructureVersionId: { type: Schema.Types.ObjectId, required: true },

    effectiveFrom: { type: Date, required: true },
    effectiveTo:   { type: Date, default: null },

    annualCTC:  { type: Number, required: true, min: 0 },
    monthlyCTC: { type: Number, required: true, min: 0 },
    currency:   { type: String, default: 'INR' },

    components: { type: [EmployeeSalaryComponentSchema], default: [] },

    payrollGroupId: { type: Schema.Types.ObjectId, ref: 'PayrollGroup', default: null },

    status: { type: String, enum: EMPLOYEE_SALARY_STATUSES, default: 'active' },

    sourceRevisionId: { type: Schema.Types.ObjectId, ref: 'SalaryRevision', default: null },
    reason: { type: String, default: 'Initial assignment' },

    bankAccountNumber: { type: String, select: false },
    bankIfsc:          { type: String, select: false },
    bankAccountName:   { type: String, select: false },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

// The query this whole module leans on: "what was this employee's salary on date X".
EmployeeSalarySchema.index({ workspaceId: 1, employeeId: 1, effectiveFrom: -1 });
EmployeeSalarySchema.index({ workspaceId: 1, employeeId: 1, status: 1 });
// At most one OPEN (effectiveTo: null) row per employee at a time.
EmployeeSalarySchema.index(
  { workspaceId: 1, employeeId: 1, effectiveTo: 1 },
  { unique: true, partialFilterExpression: { effectiveTo: null, status: 'active' } }
);

export default mongoose.model<IEmployeeSalary>('EmployeeSalary', EmployeeSalarySchema);
