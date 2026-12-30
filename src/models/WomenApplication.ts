import { Schema, model, Document } from 'mongoose';

// Application form for the "Women Entrepreneurs · 2027" support program on the marketing site.
// The option lists mirror the dropdowns in the website form (gh1 WomenEntrepreneursApplication.jsx).
export const WOMEN_PROGRAM = 'women-entrepreneurs-2027' as const;

export const WOMEN_INDUSTRIES = [
  'Technology / SaaS', 'Retail / E-commerce', 'Education', 'Health / Wellness',
  'Professional Services', 'Food / Hospitality', 'Manufacturing', 'Creative / Media', 'Other',
] as const;
export const WOMEN_ROLES = ['Founder', 'Co-founder', 'Owner', 'Director', 'Other'] as const;
export const WOMEN_TEAM_SIZES = ['Just me', '2–5', '6–10', '11–25', '26+'] as const;

/** The program is for businesses started in this window (same limits as the form's date picker). */
export const WOMEN_START_MIN = '2026-01-01';
export const WOMEN_START_MAX = '2026-12-31';

export interface IWomenApplication extends Document {
  program: string;
  fullName: string;
  email: string;
  phone: string;
  city: string;
  businessName: string;
  industry: typeof WOMEN_INDUSTRIES[number];
  role: typeof WOMEN_ROLES[number];
  startDate: string; // YYYY-MM-DD
  website?: string;
  teamSize: typeof WOMEN_TEAM_SIZES[number];
  description: string;
  challenge: string;
  social?: string;
  consent: boolean;
  isRead: boolean;
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const womenApplicationSchema = new Schema<IWomenApplication>(
  {
    program:      { type: String, default: WOMEN_PROGRAM, index: true },
    fullName:     { type: String, required: true, trim: true, maxlength: 120 },
    email:        { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    phone:        { type: String, required: true, trim: true, maxlength: 40 },
    city:         { type: String, required: true, trim: true, maxlength: 120 },
    businessName: { type: String, required: true, trim: true, maxlength: 160 },
    industry:     { type: String, enum: WOMEN_INDUSTRIES, required: true },
    role:         { type: String, enum: WOMEN_ROLES, required: true },
    startDate:    { type: String, required: true },
    website:      { type: String, trim: true, maxlength: 300 },
    teamSize:     { type: String, enum: WOMEN_TEAM_SIZES, required: true },
    description:  { type: String, required: true, trim: true, maxlength: 4000 },
    challenge:    { type: String, required: true, trim: true, maxlength: 4000 },
    social:       { type: String, trim: true, maxlength: 300 },
    consent:      { type: Boolean, required: true },
    isRead:       { type: Boolean, default: false },
    isDeleted:    { type: Boolean, default: false },
  },
  { timestamps: true }
);

womenApplicationSchema.index({ isDeleted: 1, createdAt: -1 });

export default model<IWomenApplication>('WomenApplication', womenApplicationSchema);
