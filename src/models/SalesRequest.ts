import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * "Talk to sales" from the public pricing calculator — typically more seats
 * than the self-serve maximum, or custom terms. No login needed. The
 * SuperAdmin works the queue (GET/PATCH /api/superadmin/billing/sales-requests).
 */
export const SALES_REQUEST_STATUSES = ['new', 'contacted', 'qualified', 'won', 'lost'] as const;
export type SalesRequestStatus = typeof SALES_REQUEST_STATUSES[number];

export interface ISalesRequest extends Document {
  name: string;
  email: string;
  phone?: string;
  company?: string;
  seats?: number;
  modules?: string[];
  currency?: string;
  message?: string;
  configurationId?: Types.ObjectId;
  workspaceId?: Types.ObjectId;
  status: SalesRequestStatus;
  notes?: string;
  handledBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const SalesRequestSchema = new Schema<ISalesRequest>(
  {
    name:            { type: String, required: true, trim: true, maxlength: 120 },
    email:           { type: String, required: true, trim: true, lowercase: true, maxlength: 200 },
    phone:           { type: String, trim: true, maxlength: 40 },
    company:         { type: String, trim: true, maxlength: 200 },
    seats:           { type: Number, min: 1 },
    modules:         { type: [String], default: undefined },
    currency:        String,
    message:         { type: String, trim: true, maxlength: 2000 },
    configurationId: { type: Schema.Types.ObjectId, ref: 'PricingConfiguration' },
    workspaceId:     { type: Schema.Types.ObjectId, ref: 'User' },
    status:          { type: String, enum: SALES_REQUEST_STATUSES, default: 'new' },
    notes:           { type: String, maxlength: 5000 },
    handledBy:       String,
  },
  { timestamps: true }
);

SalesRequestSchema.index({ status: 1, createdAt: -1 });

export default mongoose.model<ISalesRequest>('SalesRequest', SalesRequestSchema);
