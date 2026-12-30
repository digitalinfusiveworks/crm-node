import mongoose, { Document, Schema } from 'mongoose';

export type DeductionReason = 'absent' | 'short_hours';
export type ReversalReason = 'leave_approved' | 'correction_approved' | 'holiday' | 'wfh_approved' | 'admin_edit';

export interface IEarnedLeaveDeduction extends Document {
  workspaceId:  mongoose.Types.ObjectId;
  teamMemberId: mongoose.Types.ObjectId;
  leaveTypeId:  mongoose.Types.ObjectId; // the Earned Leave type deducted from
  date:         Date;                    // the attendance date this deduction is for
  reason:       DeductionReason;
  hoursWorked?: number;                  // present for 'short_hours', absent for 'absent'
  amount:       number;                  // days actually deducted (may be less than the
                                          // computed amount if balance ran out — capped at 0)
  reversedAt?:     Date | null;           // set when the whole deduction was given back
  reversedReason?: ReversalReason;
  refundedAmount?: number;                // days given back when only part was
}

const EarnedLeaveDeductionSchema = new Schema<IEarnedLeaveDeduction>(
  {
    workspaceId:  { type: Schema.Types.ObjectId, ref: 'User',        required: true },
    teamMemberId: { type: Schema.Types.ObjectId, ref: 'TeamMember',  required: true },
    leaveTypeId:  { type: Schema.Types.ObjectId, ref: 'LeaveType',   required: true },
    date:         { type: Date, required: true },
    reason:       { type: String, enum: ['absent', 'short_hours'], required: true },
    hoursWorked:  { type: Number },
    amount:       { type: Number, required: true, min: 0 },
    reversedAt:     { type: Date, default: null },
    reversedReason: { type: String, enum: ['leave_approved', 'correction_approved', 'holiday', 'wfh_approved', 'admin_edit'] },
    refundedAmount: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// One auto-deduction record per member per day — also gives idempotency for the daily job
EarnedLeaveDeductionSchema.index({ teamMemberId: 1, date: 1 }, { unique: true });
EarnedLeaveDeductionSchema.index({ workspaceId: 1, date: 1 });

export default mongoose.model<IEarnedLeaveDeduction>('EarnedLeaveDeduction', EarnedLeaveDeductionSchema);
