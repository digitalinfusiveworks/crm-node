import mongoose, { Document, Schema } from 'mongoose';

export interface IWFHRequest extends Document {
  workspaceId:    mongoose.Types.ObjectId;
  requestedBy:    mongoose.Types.ObjectId;
  startDate:      Date;
  endDate:        Date;
  totalDays:      number;                       // 0.5 for a half-day request
  isHalfDay:      boolean;                      // single-day request for one half of the day
  halfDayPeriod?: 'morning' | 'afternoon' | null;
  reason:         string;
  isAssigned:     boolean;                      // true when an owner/admin assigned it directly (created already approved)
  status:         'pending' | 'approved' | 'rejected' | 'cancelled' | 'revoked';
  reviewerId?:    mongoose.Types.ObjectId;
  reviewerModel?: 'User' | 'TeamMember';
  reviewNote?:    string;
  reviewedAt?:    Date;
  remarks?:       string;
  placeId?:       mongoose.Types.ObjectId | null;   // location chosen when applying; empty = any approved one
  placeLabel?:    string;
  attachmentId?:  mongoose.Types.ObjectId | null;
  remote?:        IRemoteLocation | null;          // approved (or proposed, while pending) working location
  locationChange?: (IRemoteLocation & { reason: string; requestedAt: Date }) | null; // awaiting approval
  cancellationRequest?: { reason: string; requestedAt: Date } | null;   // approval stands until decided
  history:        Array<{ action: string; by: mongoose.Types.ObjectId; byName?: string; at: Date; note?: string; remote?: IRemoteLocation }>;
}

export interface IRemoteLocation { latitude: number; longitude: number; address?: string }

const RemoteSchema = new Schema({ latitude: Number, longitude: Number, address: String }, { _id: false });
const HistorySchema = new Schema(
  { action: String, by: Schema.Types.ObjectId, byName: String, at: Date, note: String, remote: RemoteSchema },
  { _id: false }
);

const WFHRequestSchema = new Schema<IWFHRequest>(
  {
    workspaceId:   { type: Schema.Types.ObjectId, ref: 'User',       required: true },
    requestedBy:   { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    startDate:     { type: Date, required: true },
    endDate:       { type: Date, required: true },
    totalDays:     { type: Number, required: true, min: 0.5 },
    isHalfDay:     { type: Boolean, default: false },
    halfDayPeriod: { type: String, enum: ['morning', 'afternoon'], default: null },
    reason:        { type: String, required: true, trim: true },
    isAssigned:    { type: Boolean, default: false },
    status: {
      type:    String,
      enum:    ['pending', 'approved', 'rejected', 'cancelled', 'revoked'],
      default: 'pending',
    },
    reviewerId:    { type: Schema.Types.ObjectId, refPath: 'reviewerModel', default: null },
    reviewerModel: { type: String, enum: ['User', 'TeamMember'], default: null },
    reviewNote:    { type: String, default: null },
    reviewedAt:    { type: Date, default: null },
    remarks:       { type: String, trim: true },
    placeId:       { type: Schema.Types.ObjectId, ref: 'WfhPlace' },
    placeLabel:    { type: String },
    attachmentId:  { type: Schema.Types.ObjectId, ref: 'FileAsset' },
    // Home addresses are private: only queries for the person, their reviewer or an owner/Admin select these.
    remote:        { type: RemoteSchema, select: false },
    locationChange: {
      type: new Schema({ latitude: Number, longitude: Number, address: String, reason: String, requestedAt: Date }, { _id: false }),
      select: false,
    },
    cancellationRequest: { type: new Schema({ reason: String, requestedAt: Date }, { _id: false }) },
    history:       { type: [HistorySchema], default: undefined, select: false },
  },
  { timestamps: true }
);

// Fast lookup for a reviewer's pending queue, and for the workspace-wide admin view
WFHRequestSchema.index({ reviewerId: 1, status: 1 });
WFHRequestSchema.index({ workspaceId: 1, status: 1 });
// Fast overlap check when a member submits a new request
WFHRequestSchema.index({ requestedBy: 1, status: 1, startDate: 1, endDate: 1 });

export default mongoose.model<IWFHRequest>('WFHRequest', WFHRequestSchema);
