import mongoose, { Document, Schema } from 'mongoose';

export interface IShiftSnapshot {
  name:      string;
  startTime: string;
  endTime:   string;
}

export type CorrectionStatus = 'none' | 'pending' | 'approved' | 'rejected';
export type AttendanceStatus = 'present' | 'wfh';
export type DayStatus = 'present' | 'half_day' | 'absent';

export interface IAttendance extends Document {
  teamMemberId:     mongoose.Types.ObjectId;
  workspaceId:      mongoose.Types.ObjectId; // owner's User._id — for scoping queries
  date:             Date;                    // start of day in UTC (no time component)
  checkIn:          Date;
  checkOut?:        Date;
  isLate:           boolean;
  isAutoCheckout:   boolean;
  hoursWorked?:     number;                  // set on checkout
  dayStatus?:       DayStatus;                // present/half_day/absent, classified from hoursWorked
                                              // against the workspace's attendanceSettings (see
                                              // utils/attendanceStatus.ts). Set at checkout / auto-checkout —
                                              // stays unset while the member is still checked in (no hoursWorked
                                              // yet to classify). Applies the same to WFH and in-office days.
  shiftSnapshot:    IShiftSnapshot;          // snapshot at time of punch — preserved if shift changes later
  requiresReview:   boolean;                 // true when auto-checked out — needs member correction
  correctionStatus: CorrectionStatus;        // tracks review lifecycle
  edits:            Array<{ by: mongoose.Types.ObjectId; at: Date; reason: string;
                            from: { checkIn: Date | null; checkOut: Date | null };
                            to:   { checkIn: Date | null; checkOut: Date | null } }>; // owner/Admin changes
  status:           AttendanceStatus;        // 'wfh' when an approved WFH request covers this date, else 'present'.
                                              // 'on_leave' is not stored here — it's computed at query time from
                                              // approved LeaveRequests (no attendance row exists for a leave day).
  // Geo-fencing. All optional: nothing is stored when no location rule applied.
  officeLocationId?:  mongoose.Types.ObjectId | null; // branch used; null = the workspace's main office
  wfhRequestId?:      mongoose.Types.ObjectId | null;
  checkInLocation?:   IPunchLocation;
  checkOutLocation?:  IPunchLocation;
  verificationStatus?: 'verified' | 'not_required' | 'flagged' | 'exception';
  appliedPolicy?:     { officeEnabled: boolean; wfhEnabled: boolean };
  policyVersion?:     number;
}

export interface IPunchLocation {
  latitude: number; longitude: number; accuracy: number; capturedAt: Date;
  distanceMeters?: number; radiusMeters?: number; mode: 'office' | 'wfh';
}

const ShiftSnapshotSchema = new Schema<IShiftSnapshot>(
  {
    name:      { type: String, required: true },
    startTime: { type: String, required: true },
    endTime:   { type: String, required: true },
  },
  { _id: false }
);

const TimesSchema = new Schema({ checkIn: Date, checkOut: Date }, { _id: false });
const PunchLocationSchema = new Schema(
  {
    latitude: Number, longitude: Number, accuracy: Number, capturedAt: Date,
    distanceMeters: Number, radiusMeters: Number, mode: { type: String, enum: ['office', 'wfh'] },
  },
  { _id: false }
);
const EditSchema = new Schema(
  { by: Schema.Types.ObjectId, at: Date, reason: String, from: TimesSchema, to: TimesSchema },
  { _id: false }
);

const AttendanceSchema = new Schema<IAttendance>(
  {
    teamMemberId:   { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    workspaceId:    { type: Schema.Types.ObjectId, ref: 'User', required: true },
    date:           { type: Date, required: true },
    checkIn:        { type: Date, required: true },
    checkOut:       { type: Date },
    isLate:         { type: Boolean, default: false },
    isAutoCheckout:   { type: Boolean, default: false },
    hoursWorked:      { type: Number },
    dayStatus:        { type: String, enum: ['present', 'half_day', 'absent'] },
    shiftSnapshot:    { type: ShiftSnapshotSchema, required: true },
    requiresReview:   { type: Boolean, default: false },
    correctionStatus: { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none' },
    status:           { type: String, enum: ['present', 'wfh'], default: 'present' },
    edits:            { type: [EditSchema], default: [] },
    officeLocationId: { type: Schema.Types.ObjectId, ref: 'Location' },
    wfhRequestId:     { type: Schema.Types.ObjectId, ref: 'WFHRequest' },
    // Coordinates are private: team-wide queries never return them unless they ask explicitly.
    checkInLocation:  { type: PunchLocationSchema, select: false },
    checkOutLocation: { type: PunchLocationSchema, select: false },
    verificationStatus: { type: String, enum: ['verified', 'not_required', 'flagged', 'exception'] },
    appliedPolicy:    { type: new Schema({ officeEnabled: Boolean, wfhEnabled: Boolean }, { _id: false }) },
    policyVersion:    { type: Number },
  },
  { timestamps: true }
);

// One record per member per day
AttendanceSchema.index({ teamMemberId: 1, date: 1 }, { unique: true });
// Fast workspace-level queries (admin dashboard)
AttendanceSchema.index({ workspaceId: 1, date: 1 });

export default mongoose.model<IAttendance>('Attendance', AttendanceSchema);
