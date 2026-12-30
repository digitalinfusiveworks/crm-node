import mongoose, { Document, Schema } from 'mongoose';

/**
 * KeywordsFly's own seller details, printed on every GST invoice. A single
 * document (key: 'default'), edited by the SuperAdmin. `missingSellerFields()`
 * in services/payments/invoiceService.ts lists what is still empty — live
 * mode refuses to issue invoices until it is complete.
 *
 * Confirm SAC code and invoice wording with the CA before go-live.
 */
export interface IPlatformBillingProfile extends Document {
  key: 'default';
  legalName?: string;
  tradeName?: string;
  gstin?: string;
  pan?: string;
  cin?: string;
  address?: string;
  city?: string;
  state?: string;
  stateCode?: string;        // 2-digit GST state code, e.g. "09" for Uttar Pradesh
  postalCode?: string;
  country: string;
  sacCode?: string;
  lutArn?: string;           // Letter of Undertaking ARN, for zero-rated exports
  lutFy?: string;            // financial year the LUT covers, e.g. "2026-27"
  invoicePrefix: string;     // "KF" → KF/26-27/000123
  creditNotePrefix: string;  // "KFCN" → KFCN/26-27/0001
  signatoryName?: string;
  supportEmail?: string;
  supportPhone?: string;
  logoFileId?: string;
  eInvoicingRequired: boolean; // IRN generation — not built yet, flag only
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PlatformBillingProfileSchema = new Schema<IPlatformBillingProfile>(
  {
    key:              { type: String, enum: ['default'], default: 'default', unique: true },
    legalName:        { type: String, trim: true },
    tradeName:        { type: String, trim: true },
    gstin:            { type: String, trim: true, uppercase: true },
    pan:              { type: String, trim: true, uppercase: true },
    cin:              { type: String, trim: true, uppercase: true },
    address:          { type: String, trim: true },
    city:             { type: String, trim: true },
    state:            { type: String, trim: true },
    stateCode:        { type: String, trim: true },
    postalCode:       { type: String, trim: true },
    country:          { type: String, default: 'India' },
    sacCode:          { type: String, trim: true },
    lutArn:           { type: String, trim: true },
    lutFy:            { type: String, trim: true },
    invoicePrefix:    { type: String, default: 'KF', trim: true },
    creditNotePrefix: { type: String, default: 'KFCN', trim: true },
    signatoryName:    { type: String, trim: true },
    supportEmail:     { type: String, trim: true, lowercase: true },
    supportPhone:     { type: String, trim: true },
    logoFileId:       String,
    eInvoicingRequired: { type: Boolean, default: false },
    updatedBy:        String,
  },
  { timestamps: true }
);

export default mongoose.model<IPlatformBillingProfile>('PlatformBillingProfile', PlatformBillingProfileSchema);
