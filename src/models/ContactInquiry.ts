import { Schema, model, Document } from 'mongoose';

export const JOB_ROLES = ['founder', 'ceo', 'sales', 'marketing', 'operations', 'hr', 'it', 'other'] as const;
export const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201-500', '500+'] as const;
export const REQUIREMENTS = ['crm', 'sales', 'marketing', 'support', 'team', 'ai', 'analytics', 'complete'] as const;

export interface IContactInquiry extends Document {
  fullName: string;
  workEmail: string;
  phone: string;
  companyName: string;
  jobRole: typeof JOB_ROLES[number];
  companySize: typeof COMPANY_SIZES[number];
  requirements: typeof REQUIREMENTS[number][];
  message?: string;
  isRead: boolean;
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const contactInquirySchema = new Schema<IContactInquiry>(
  {
    fullName:    { type: String, required: true, trim: true },
    workEmail:   { type: String, required: true, trim: true, lowercase: true },
    phone:       { type: String, required: true, trim: true },
    companyName: { type: String, required: true, trim: true },
    jobRole:     { type: String, enum: JOB_ROLES, required: true },
    companySize: { type: String, enum: COMPANY_SIZES, required: true },
    requirements: { type: [String], enum: REQUIREMENTS, default: [] },
    message:     { type: String, trim: true },
    isRead:      { type: Boolean, default: false },
    isDeleted:   { type: Boolean, default: false },
  },
  { timestamps: true }
);

contactInquirySchema.index({ createdAt: -1 });

export default model<IContactInquiry>('ContactInquiry', contactInquirySchema);