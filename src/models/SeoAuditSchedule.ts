import mongoose, { Document, Schema } from 'mongoose';
import { AUDIT_MODES } from '../services/seo/constants';

export interface ISeoAuditSchedule extends Document {
  name: string;
  scope: 'all' | 'category' | 'pages';
  category?: string;
  pageIds: mongoose.Types.ObjectId[];
  frequency: 'weekly' | 'monthly' | 'custom';
  dayOfWeek: number;   // 0 = Sunday … 6 = Saturday (weekly)
  dayOfMonth: number;  // 1–28 (monthly)
  intervalDays: number; // custom: every N days
  hour: number;        // 0–23, in `timezone`
  timezone: string;    // IANA name, e.g. Asia/Kolkata
  mode: (typeof AUDIT_MODES)[number];
  isEnabled: boolean;
  nextRunAt?: Date;
  lastRunAt?: Date;
  lastJobId?: mongoose.Types.ObjectId;
  runCount: number;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const SeoAuditScheduleSchema = new Schema<ISeoAuditSchedule>(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    scope: { type: String, enum: ['all', 'category', 'pages'], default: 'all' },
    category: { type: String, trim: true },
    pageIds: { type: [{ type: Schema.Types.ObjectId, ref: 'SeoPage' }], default: [] },
    frequency: { type: String, enum: ['weekly', 'monthly', 'custom'], default: 'weekly' },
    dayOfWeek: { type: Number, default: 1, min: 0, max: 6 },
    dayOfMonth: { type: Number, default: 1, min: 1, max: 28 },
    intervalDays: { type: Number, default: 7, min: 1, max: 365 },
    hour: { type: Number, default: 2, min: 0, max: 23 },
    timezone: { type: String, default: 'UTC' },
    mode: { type: String, enum: AUDIT_MODES, default: 'html' },
    isEnabled: { type: Boolean, default: true, index: true },
    nextRunAt: { type: Date, index: true },
    lastRunAt: { type: Date },
    lastJobId: { type: Schema.Types.ObjectId, ref: 'SeoAuditJob' },
    runCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId },
  },
  { timestamps: true }
);

export default mongoose.model<ISeoAuditSchedule>('SeoAuditSchedule', SeoAuditScheduleSchema);
