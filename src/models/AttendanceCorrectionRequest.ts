import mongoose, { Document, Schema } from 'mongoose';

export type CorrectionRequestStatus = 'pending' | 'approved' | 'rejected';

export interface IAttendanceCorrectionRequest extends Document {
  attendanceId:   mongoose.Types.ObjectId;
  requestedBy:    mongoose.Types.ObjectId;
  workspaceId:    mongoose.Types.ObjectId;
  proposedCheckIn?:  Date;   
  proposedCheckOut?: Date;  
  reason:         string;
  status:         CorrectionRequestStatus;
  reviewerId:     mongoose.Types.ObjectId;
  reviewerModel:  'User' | 'TeamMember';
  reviewNote?:    string;
  reviewedAt?:    Date;
}

const AttendanceCorrectionRequestSchema = new Schema<IAttendanceCorrectionRequest>(
  {
    attendanceId:     { type: Schema.Types.ObjectId, ref: 'Attendance', required: true },
    requestedBy:      { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    workspaceId:      { type: Schema.Types.ObjectId, ref: 'User', required: true },
    proposedCheckIn:  { type: Date },               
    proposedCheckOut: { type: Date },                
    reason:           { type: String, required: true, trim: true },
    status:           { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    reviewerId:       { type: Schema.Types.ObjectId, required: true, refPath: 'reviewerModel' },
    reviewerModel:    { type: String, enum: ['User', 'TeamMember'], required: true },
    reviewNote:       { type: String, trim: true },
    reviewedAt:       { type: Date },
  },
  { timestamps: true }
);
// One pending/open correction per attendance record at a time
AttendanceCorrectionRequestSchema.index({ attendanceId: 1 }, { unique: true });
// Fast lookup for reviewer's pending queue
AttendanceCorrectionRequestSchema.index({ reviewerId: 1, status: 1 });

export default mongoose.model<IAttendanceCorrectionRequest>(
  'AttendanceCorrectionRequest',
  AttendanceCorrectionRequestSchema
);
