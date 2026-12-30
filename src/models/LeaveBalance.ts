import mongoose, { Document, Schema } from 'mongoose';

export interface ILeaveBalance extends Document {
  workspaceId:  mongoose.Types.ObjectId;
  teamMemberId: mongoose.Types.ObjectId;
  leaveTypeId:  mongoose.Types.ObjectId;
  year:         number;
  allocated:    number;
  carriedOver:  number;
  used:         number;
  // Months (0=Jan … 11=Dec) already credited by the monthly accrual job this year.
  // Only relevant for system-default types (e.g. Earned Leave) — prevents double-crediting
  // if the accrual job is re-run for the same month.
  accrualMonthsCredited: number[];
}

const LeaveBalanceSchema = new Schema<ILeaveBalance>(
  {
    workspaceId:  { type: Schema.Types.ObjectId, ref: 'User',        required: true },
    teamMemberId: { type: Schema.Types.ObjectId, ref: 'TeamMember',  required: true },
    leaveTypeId:  { type: Schema.Types.ObjectId, ref: 'LeaveType',   required: true },
    year:         { type: Number, required: true },
    allocated:    { type: Number, required: true, min: 0 },
    carriedOver:  { type: Number, default: 0, min: 0 },
    used:         { type: Number, default: 0, min: 0 },
    accrualMonthsCredited: { type: [Number], default: [] },
  },
  { timestamps: true }
);

// One balance record per member per leave type per year
LeaveBalanceSchema.index({ teamMemberId: 1, leaveTypeId: 1, year: 1 }, { unique: true });

export default mongoose.model<ILeaveBalance>('LeaveBalance', LeaveBalanceSchema);
