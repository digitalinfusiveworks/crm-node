import mongoose, { Document, Schema } from 'mongoose';

// Records "who changed what, when, from what, to what, and why" for an
// employee's organizational fields (department, designation, location,
// employment type, joining date, reporting manager). Kept generic/free-form
// per field so future directory fields can log here without a schema change —
// same pattern Client.activity[].type uses.

export interface IEmployeeAuditLog extends Document {
  workspaceId:  mongoose.Types.ObjectId;
  employeeId:   mongoose.Types.ObjectId; // ref TeamMember — the employee changed
  field:        string;                  // e.g. "reportingManager", "department", "employmentType"
  beforeValue:  string | null;           // human-readable snapshot, not a raw ObjectId
  afterValue:   string | null;
  reason?:      string;
  actorId:      mongoose.Types.ObjectId;
  actorModel:   'User' | 'TeamMember';
  actorName:    string;
  at:           Date;
}

const EmployeeAuditLogSchema = new Schema<IEmployeeAuditLog>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId:  { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    field:       { type: String, required: true },
    beforeValue: { type: String, default: null },
    afterValue:  { type: String, default: null },
    reason:      { type: String, default: '' },
    actorId:     { type: Schema.Types.ObjectId, required: true },
    actorModel:  { type: String, enum: ['User', 'TeamMember'], required: true },
    actorName:   { type: String, required: true },
    at:          { type: Date, default: Date.now },
  },
  { timestamps: false }
);

EmployeeAuditLogSchema.index({ workspaceId: 1, employeeId: 1, at: -1 });

export default mongoose.model<IEmployeeAuditLog>('EmployeeAuditLog', EmployeeAuditLogSchema);
