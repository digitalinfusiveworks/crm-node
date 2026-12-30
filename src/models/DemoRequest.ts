import { Schema, model, Document } from 'mongoose';

export const JOB_ROLES = ['founder', 'ceo', 'sales', 'marketing', 'operations', 'hr', 'it', 'other'] as const;
export const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201-500', '500+'] as const;
export const DEMO_INTERESTS = ['crm', 'sales', 'marketing', 'support', 'team', 'ai', 'analytics', 'complete'] as const;

export interface IDemoRequest extends Document {
  fullName: string;
  workEmail: string;
  phone: string;
  companyName: string;
  jobRole: typeof JOB_ROLES[number];
  companySize: typeof COMPANY_SIZES[number];
  interests: typeof DEMO_INTERESTS[number][];
  currentSystem?: string;
  message?: string;
  date: string;        // "YYYY-MM-DD" — the booked demo date
  slotKey: string;     // "10:00-10:45" (24h) — used for the double-booking uniqueness check
  slotLabel: string;   // "10:00 AM – 10:45 AM" — display copy, stored so admin doesn't need to recompute it
  isRead: boolean;
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const demoRequestSchema = new Schema<IDemoRequest>(
  {
    fullName:      { type: String, required: true, trim: true },
    workEmail:     { type: String, required: true, trim: true, lowercase: true },
    phone:         { type: String, required: true, trim: true },
    companyName:   { type: String, required: true, trim: true },
    jobRole:       { type: String, enum: JOB_ROLES, required: true },
    companySize:   { type: String, enum: COMPANY_SIZES, required: true },
    interests:     { type: [String], enum: DEMO_INTERESTS, default: [] },
    currentSystem: { type: String, trim: true },
    message:       { type: String, trim: true },
    date:          { type: String, required: true },
    slotKey:       { type: String, required: true },
    slotLabel:     { type: String, required: true },
    isRead:        { type: Boolean, default: false },
    isDeleted:     { type: Boolean, default: false },
  },
  { timestamps: true }
);

// The hard double-booking guard: two non-deleted requests can never share the
// same date + slotKey. Mongo enforces this atomically at insert time (error
// code 11000 on conflict), which is what actually prevents a race between two
// people submitting the same slot at once — the availability check on GET
// /slots is just a convenience for the UI, not the source of truth.
demoRequestSchema.index(
  { date: 1, slotKey: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
demoRequestSchema.index({ createdAt: -1 });

export default model<IDemoRequest>('DemoRequest', demoRequestSchema);