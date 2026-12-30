import mongoose, { Document, Schema } from 'mongoose';

export interface ILeaveRequest extends Document {
  workspaceId:    mongoose.Types.ObjectId;
  requestedBy:    mongoose.Types.ObjectId;
  leaveTypeId?:   mongoose.Types.ObjectId;
  isLWP:          boolean;
  startDate:      Date;
  endDate:        Date;
  isHalfDay:      boolean;
  halfDayPeriod?: 'morning' | 'afternoon';
  totalDays:      number;
  reason:         string;
  status:         'pending' | 'approved' | 'rejected' | 'cancelled';
  reviewerId?:    mongoose.Types.ObjectId;
  reviewerModel?: 'User' | 'TeamMember';
  reviewNote?:    string;
  reviewedAt?:    Date;
  workedDays?:    Array<{ date: string; days: number }>; // leave returned because they worked
  workedVersion?: number;
  lastReminderOn?: string; // IST date key of the last "still pending" reminder
}

const LeaveRequestSchema = new Schema<ILeaveRequest>(
  {
    workspaceId:   { type: Schema.Types.ObjectId, ref: 'User',       required: true },
    requestedBy:   { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    leaveTypeId:   { type: Schema.Types.ObjectId, ref: 'LeaveType',  default: null },
    isLWP:         { type: Boolean, default: false },
    startDate:     { type: Date, required: true },
    endDate:       { type: Date, required: true },
    isHalfDay:     { type: Boolean, default: false },
    halfDayPeriod: { type: String, enum: ['morning', 'afternoon'], default: null },
    totalDays:     { type: Number, required: true, min: 0.5 },
    reason:        { type: String, required: true, trim: true },
    status: {
      type:    String,
      enum:    ['pending', 'approved', 'rejected', 'cancelled'],
      default: 'pending',
    },
    reviewerId:    { type: Schema.Types.ObjectId, refPath: 'reviewerModel', default: null },
    reviewerModel: { type: String, enum: ['User', 'TeamMember'], default: null },
    reviewNote:    { type: String, default: null },
    reviewedAt:    { type: Date, default: null },
    lastReminderOn: { type: String, default: null },
    workedDays:     { type: [new Schema({ date: String, days: Number }, { _id: false })], default: [] },
    workedVersion:  { type: Number, default: 0 },
  },
  { timestamps: true }
);

export default mongoose.model<ILeaveRequest>('LeaveRequest', LeaveRequestSchema);
